// B2B Admin records an external Helcim return as a financial adjustment only.
// No line items, restocking, cancellation, shipping changes or customer mail.
// DEPENDS: server.mjs shopifyFetch sends each document ONCE via the Shopify bridge.
// Order.transactions and Order.refunds are plain lists. Fetch all entries and
// cross-check transactionsCount. Refund.transactions is a connection that must
// contain zero or one transaction, so any extra page is a hard conflict.
const READ_ORDER = `query HelcimReturnOrder($id: ID!) {
  order(id: $id) {
    id name cancelledAt test displayFinancialStatus refundable currencyCode presentmentCurrencyCode
    currentTotalPriceSet { presentmentMoney { amount currencyCode } }
    totalOutstandingSet { presentmentMoney { amount currencyCode } }
    totalReceivedSet { presentmentMoney { amount currencyCode } }
    totalRefundedSet { presentmentMoney { amount currencyCode } }
    transactionsCount { count precision }
    transactions {
      id kind status gateway manualPaymentGateway parentTransaction { id }
      amountSet { presentmentMoney { amount currencyCode } }
    }
    refunds {
      id note totalRefundedSet { presentmentMoney { amount currencyCode } }
      transactions(first: 2) { nodes { id } pageInfo { hasNextPage } }
    }
  }
}`;

// https://shopify.dev/docs/api/admin-graphql/2026-04/mutations/refundCreate
const RECORD_RETURN = `mutation HelcimRecordReturn($input: RefundInput!, $key: String!) {
  refundCreate(input: $input) @idempotent(key: $key) {
    refund { id }
    userErrors { field message }
  }
}`;

const NOTE_PREFIX = 'B2B Admin | Helcim ';

function requireMatch(ok, message) {
  if (!ok) throw new Error(message);
}

function gid(value, resource) {
  return typeof value === 'string' && new RegExp('^gid://shopify/' + resource + '/[1-9][0-9]*$').test(value);
}

function matchesMoney(bag, cents) {
  const value = bag?.presentmentMoney;
  if (value?.currencyCode !== 'USD' || typeof value.amount !== 'string') return false;
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(value.amount);
  return !!match && Number(match[1] + (match[2] ?? '').padEnd(2, '0')) === cents;
}

// WHAT: isolate bridge errors (which can include a raw HTTP body) from staff and audit logs.
async function request(shopifyFetch, document, variables) {
  const failure = document === RECORD_RETURN
    ? 'Shopify refund was not confirmed. Check its status without resubmitting.'
    : 'Could not verify Shopify payment history.';
  let result;
  try {
    // Never follow a 307/308 that would repeat the mutation POST.
    result = await shopifyFetch(document, variables, {redirect:'error'});
  } catch (cause) {
    // Do not propagate the bridge's raw HTTP response through Error.cause.
    throw new Error(cause?.name === 'TimeoutError' ? `Shopify timed out. ${failure}` : failure);
  }
  requireMatch(result?.data && (!('errors' in result) ||
    (Array.isArray(result.errors) && !result.errors.length)), failure);
  return result.data;
}

// WHAT: identify a single successful manual sale across preflight and reconciliation.
// CHANGE-GUARD: Shopify can retain a pending manual SALE as the successful sale's
// parent, and zero-value edits as refunds with no transactions. Neither is money.
// INVARIANT(S): every other transaction must be the one verified refund, if expected.
async function readPayment(shopifyFetch, plan, refunded) {
  const { orderGid, amountCents, currency, orderName } = plan;
  requireMatch(gid(orderGid, 'Order') && currency === 'USD' &&
    Number.isSafeInteger(amountCents) && amountCents > 0, 'Invalid Shopify order or return amount.');
  const { order } = await request(shopifyFetch, READ_ORDER, { id: orderGid });
  // Shopify's test flag describes the order. The external payment can still be real.
  // DEPENDS: the signed plan binds this flag and the independent Helcim purchase proof.
  requireMatch(order?.id === orderGid && typeof order.name === 'string' && order.name &&
    (orderName === undefined || order.name === orderName) && typeof order.test === 'boolean' &&
    (plan.test === undefined || order.test === plan.test) &&
    order.cancelledAt === null, 'Shopify order is missing, changed or cancelled.');
  requireMatch(order.currencyCode === currency && order.presentmentCurrencyCode === currency &&
    matchesMoney(order.totalReceivedSet, amountCents) &&
    matchesMoney(order.totalRefundedSet, refunded ? amountCents : 0),
    'Shopify payment or refund totals do not match Helcim.');
  if (!refunded) {
    requireMatch(order.displayFinancialStatus === 'PAID' && order.refundable === true &&
      matchesMoney(order.totalOutstandingSet, 0) && matchesMoney(order.currentTotalPriceSet, amountCents),
      'Shopify must show the full order paid and refundable.');
  } else {
    requireMatch(order.displayFinancialStatus === 'REFUNDED', 'Shopify has not confirmed a full refund.');
  }

  const { transactions: tx, transactionsCount: count, refunds } = order;
  requireMatch(Array.isArray(tx) && count?.precision === 'EXACT' && count.count === tx.length &&
    new Set(tx.map(t => t?.id)).size === tx.length && Array.isArray(refunds) &&
    new Set(refunds.map(r => r?.id)).size === refunds.length,
    'Shopify payment history is incomplete.');
  requireMatch(tx.every(t => gid(t?.id, 'OrderTransaction') && t.gateway === 'manual' &&
    t.manualPaymentGateway === true), 'Only Shopify manual payments can be reconciled with Helcim.');
  const sale = tx.find(t => t.kind === 'SALE' && t.status === 'SUCCESS');
  const pending = tx.find(t => t.kind === 'SALE' && t.status === 'PENDING');
  const credit = refunded && tx.find(t => t.kind === 'REFUND' && t.status === 'SUCCESS');
  requireMatch(sale && matchesMoney(sale.amountSet, amountCents) &&
    (pending ? pending.parentTransaction === null && sale.parentTransaction?.id === pending.id
      : sale.parentTransaction === null) &&
    tx.every(t => t === sale || t === pending || t === credit),
    'Shopify must have a single successful manual sale for the Helcim amount.');
  if (refunded) {
    requireMatch(credit && credit.parentTransaction?.id === sale.id && matchesMoney(credit.amountSet, amountCents),
      'Shopify refund transaction does not match the original sale.');
  }
  let receipt;
  for (const item of refunds) {
    const nodes = item?.transactions?.nodes;
    requireMatch(gid(item?.id, 'Refund') && item.transactions?.pageInfo?.hasNextPage === false &&
      Array.isArray(nodes), 'Shopify refund history is incomplete.');
    if (nodes.length === 0 && matchesMoney(item.totalRefundedSet, 0)) {
      requireMatch(item.note === null || (typeof item.note === 'string' && !item.note.startsWith(NOTE_PREFIX)),
        'An earlier Shopify return needs review.');
      continue;
    }
    requireMatch(credit && !receipt && nodes.length === 1 && nodes[0]?.id === credit.id &&
      matchesMoney(item.totalRefundedSet, amountCents), 'Found a conflicting Shopify refund.');
    receipt = item;
  }
  return { orderName: order.name, parentId: sale.id, test: order.test, receipt };
}

// WHAT: read-only eligibility check before the caller sends any money via Helcim.
export async function preflightShopifyReturn(shopifyFetch, { orderGid, amountCents, currency }) {
  const plan = { orderGid, amountCents, currency };
  const { orderName, parentId, test } = await readPayment(shopifyFetch, plan, false);
  return { ...plan, orderName, parentId, test };
}

// DEPENDS: read-only reconciliation matches this exact, server-generated note.
function returnNote({ action, helcimTransactionId: id, parentId, test }) {
  requireMatch(typeof test === 'boolean' && gid(parentId, 'OrderTransaction') && ['void', 'refund'].includes(action) &&
    (typeof id === 'string' || Number.isSafeInteger(id)) && /^[1-9]\d*$/.test(String(id)),
    'Invalid Helcim return reference.');
  return `${NOTE_PREFIX}${action} confirmed | transaction ${id}`;
}

// WHAT: establish proof independently of the mutation response, including after a timeout.
// INVARIANT(S): no second write, even when the refund is absent or still pending.
export async function verifyShopifyReturn(shopifyFetch, { ...plan }) {
  const note = returnNote(plan);
  const { parentId, receipt } = await readPayment(shopifyFetch, plan, true);
  requireMatch(parentId === plan.parentId && receipt?.note === note,
    'Could not match the Shopify refund to this Helcim return.');
  return { refundId: receipt.id, financialStatus: 'REFUNDED' };
}

// WHAT: record a confirmed external void/refund on the original manual payment.
// DEPENDS: the caller persists Helcim confirmation first. Its synchronous beforeWrite
// must atomically claim the same intent and key, returning true exactly once.
// CHANGE-GUARD: keep the claim adjacent to the mutation. Any throw holds for review.
export async function syncShopifyReturn(shopifyFetch, { beforeWrite, idempotencyKey, ...plan }) {
  const note = returnNote(plan);
  requireMatch(typeof beforeWrite === 'function' && typeof idempotencyKey === 'string' &&
    /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(idempotencyKey),
    'A durable Shopify refund claim and key are required.');
  const { parentId } = await readPayment(shopifyFetch, plan, false);
  requireMatch(parentId === plan.parentId, 'Original Shopify sale changed after preflight.');
  const { orderGid: orderId, currency, amountCents } = plan;
  const amount = `${Math.floor(amountCents / 100)}.${String(amountCents % 100).padStart(2, '0')}`;
  const input = {
    orderId, currency, note, notify: false, allowOverRefunding: false,
    transactions: [{ orderId, parentId, amount, gateway: 'manual', kind: 'REFUND' }],
  };
  requireMatch(beforeWrite() === true, 'Shopify refund claim is missing or already consumed.');
  const { refundCreate } = await request(shopifyFetch, RECORD_RETURN, { input, key: idempotencyKey });
  requireMatch(Array.isArray(refundCreate?.userErrors) && !refundCreate.userErrors.length &&
    gid(refundCreate.refund?.id, 'Refund'), 'Shopify did not confirm recording the refund.');
  const proof = await verifyShopifyReturn(shopifyFetch, plan);
  requireMatch(proof.refundId === refundCreate.refund.id, 'Shopify refund ID changed during verification.');
  return proof;
}
