import { isIP } from 'node:net';

// DEPENDS: the Admin return coordinator supplies server-owned Portal/ledger facts,
// rechecks them, then durably claims the intent BEFORE executeHelcimReturn.
// That claim must survive timeouts and restarts. Helcim keys expire in five minutes.
// https://devdocs.helcim.com/docs/idempotency
const plans = new WeakMap();

function requireProof(ok, message) {
  if (!ok) throw Object.assign(new Error(message), { code: 'HELCIM_PREFLIGHT' });
}

function unconfirmed() {
  return Object.assign(new Error('Helcim did not confirm this return. Reconcile it before taking any other action.'), {
    code: 'HELCIM_UNCONFIRMED', outcomeUnknown: true,
  });
}

// Keep IDs in decimal form for comparisons. The Payment API needs an integer.
function id(value) {
  if (typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
}

// No automatic retries, including 429 and redirects. A redirected request
// could disclose the api-token or resubmit the payment.
async function request({ token, fetchImpl }, path, payment) {
  const headers = { 'api-token': token, Accept: 'application/json' };
  const init = { method: 'GET', headers, signal: AbortSignal.timeout(15_000), redirect: 'error' };
  if (payment) {
    init.method = 'POST';
    headers['Content-Type'] = 'application/json';
    headers['idempotency-key'] = payment.key;
    init.body = JSON.stringify(payment.body);
  }
  // Error bodies, network errors and parser errors can include customer data.
  // Surface only the stage and sanitized HTTP status.
  let response;
  try {
    response = await fetchImpl('https://api.helcim.com/v2' + path, init);
    if (response.status === 200 && !response.redirected) {
      const data = await response.json();
      if (data && !data.error && (data.errors === undefined ||
          (Array.isArray(data.errors) && data.errors.length === 0))) return data;
    }
  } catch {
    if (payment) throw unconfirmed();
    requireProof(false, 'Helcim verification failed while reading the response.');
  }
  if (payment) throw unconfirmed();
  const status = Number.isInteger(response?.status) ? ' (HTTP ' + response.status + ')' : '';
  requireProof(false, 'Helcim verification returned an invalid response' + status + '.');
}

function isPurchase(row, expected) {
  return row?.status === 'APPROVED' && row.type === 'purchase' &&
    id(row.transactionId) === expected.transactionId &&
    row.invoiceNumber === expected.invoiceNumber && row.currency === expected.currency &&
    row.amount === expected.amountCents / 100 && !!id(row.cardBatchId) &&
    (row.terminalId === undefined || id(row.terminalId) === expected.terminalId);
}

// Reads only. Preflight again on submit, never deserialize a preview from
// form data. Neither the plan nor the receipt carries any card information.
export async function preflightHelcimReturn(input, {
  token = process.env.HELCIM_API_TOKEN, fetchImpl = globalThis.fetch,
} = {}) {
  const { transactionId, invoiceId, invoiceNumber, amountCents, currency, terminalId } = input ?? {};
  const expected = { transactionId: id(transactionId), invoiceId: id(invoiceId), invoiceNumber,
    amountCents, currency, terminalId: id(terminalId) };
  requireProof(expected.transactionId && expected.invoiceId && expected.terminalId &&
    typeof invoiceNumber === 'string' && invoiceNumber.length <= 80 && /^[\x21-\x7e]+$/.test(invoiceNumber) &&
    Number.isSafeInteger(amountCents) && amountCents > 0 && Math.round(amountCents / 100 * 100) === amountCents &&
    ['USD', 'CAD'].includes(currency), 'Incomplete or invalid original Helcim payment details.');
  requireProof(typeof token === 'string' && token.trim() && typeof fetchImpl === 'function' &&
    !(process.env.B2B_ADMIN_MOCK === '1' && fetchImpl === globalThis.fetch), 'Helcim returns are unavailable.');
  const client = { token: token.trim(), fetchImpl };
  const result = await request(client, '/invoices/' + expected.invoiceId);
  const invoice = result.invoice ?? result;
  requireProof(id(invoice.invoiceId) === expected.invoiceId && invoice.invoiceNumber === invoiceNumber &&
    invoice.status === 'PAID' && invoice.currency === currency && invoice.amount === amountCents / 100 &&
    invoice.amountPaid === amountCents / 100 && invoice.amountDue === 0,
    'Helcim could not verify this invoice as paid in full.');

  const purchase = await request(client, '/card-transactions/' + expected.transactionId);
  requireProof(isPurchase(purchase, expected), 'The Helcim purchase does not match the original payment.');
  const cardBatchId = id(purchase.cardBatchId);
  // https://devdocs.helcim.com/reference/getcardtransactions
  // A second row already disqualifies the invoice. Only a short, single-row
  // page is eligible. A full page is never treated as complete or summed.
  const rows = await request(client, '/card-transactions?invoiceNumber=' + encodeURIComponent(invoiceNumber) + '&limit=2&page=1');
  requireProof(Array.isArray(rows) && rows.length === 1 && isPurchase(rows[0], expected) &&
    id(rows[0].cardBatchId) === cardBatchId, 'The Helcim invoice needs a transaction history review.');

  // https://devdocs.helcim.com/docs/payments — settlement state determines
  // whether to void the full purchase or refund it.
  const batch = await request(client, '/card-batches/' + cardBatchId);
  requireProof(id(batch.id) === cardBatchId && id(batch.terminalId) === expected.terminalId &&
    typeof batch.closed === 'boolean', 'Helcim batch or terminal could not be verified.');
  const plan = Object.freeze({ ...expected, cardBatchId, action: batch.closed ? 'refund' : 'reverse' });
  // Only compare tokens inside this short-lived private binding. Never serialize a card identifier.
  plans.set(plan, { ...client, cardToken: purchase.cardToken });
  return plan;
}

export async function executeHelcimReturn(plan, { idempotencyKey, ipAddress, token, fetchImpl } = {}) {
  const client = plans.get(plan);
  requireProof(client && (token === undefined || token === client.token) &&
    (fetchImpl === undefined || fetchImpl === client.fetchImpl), 'A fresh Helcim verification is required.');
  requireProof(typeof idempotencyKey === 'string' && /^[A-Za-z0-9_-]{25,36}$/.test(idempotencyKey) &&
    typeof ipAddress === 'string' && !ipAddress.includes('%') && isIP(ipAddress),
    'A valid return key and originating IP address are required.');
  // Consume synchronously before the first await, even if the request fails.
  plans.delete(plan);
  const { action, transactionId, amountCents, currency } = plan;
  // https://devdocs.helcim.com/reference/reverse and /reference/refund
  const body = action === 'reverse'
    ? { cardTransactionId: Number(transactionId), ipAddress }
    : { originalTransactionId: Number(transactionId), amount: amountCents / 100, ipAddress };
  const receipt = await request(client, '/payment/' + action, { key: idempotencyKey, body });
  const returnedId = id(receipt.transactionId);
  if (!returnedId || returnedId === transactionId || receipt.status !== 'APPROVED' ||
      receipt.type !== action || receipt.amount !== amountCents / 100 || receipt.currency !== currency ||
      (receipt.invoiceNumber === undefined && receipt.originalTransactionId === undefined) ||
      (client.cardToken && receipt.cardToken !== undefined && receipt.cardToken !== client.cardToken) ||
      (receipt.invoiceNumber !== undefined && receipt.invoiceNumber !== plan.invoiceNumber) ||
      (receipt.originalTransactionId !== undefined && id(receipt.originalTransactionId) !== transactionId) ||
      (receipt.terminalId !== undefined && id(receipt.terminalId) !== plan.terminalId) ||
      (action === 'reverse' && receipt.cardBatchId !== undefined && id(receipt.cardBatchId) !== plan.cardBatchId)) {
    throw unconfirmed();
  }
  return Object.freeze({ transactionId: returnedId, action, amountCents, currency });
}
