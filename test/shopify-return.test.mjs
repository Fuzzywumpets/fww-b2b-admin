import test from 'node:test';
import assert from 'node:assert/strict';
import { preflightShopifyReturn, syncShopifyReturn, verifyShopifyReturn } from '../lib/shopify-return.mjs';

const orderGid = 'gid://shopify/Order/123';
const saleId = 'gid://shopify/OrderTransaction/42';
const pendingId = 'gid://shopify/OrderTransaction/41';
const refundId = 'gid://shopify/Refund/77';
const creditId = 'gid://shopify/OrderTransaction/43';
const amount = { orderGid, amountCents: 1205, currency: 'USD' };
const plan = { ...amount, orderName: '#123', parentId: saleId, test: false };
const intent = {
  ...plan, action: 'refund', helcimTransactionId: '918',
  idempotencyKey: '1ab032ad-75ed-4aaf-b397-e0ee2f503a61',
};
const proof = { refundId, financialStatus: 'REFUNDED' };
const money = value => ({ presentmentMoney: { amount: value, currencyCode: 'USD' } });
const note = action => `B2B Admin | Helcim ${action} confirmed | transaction 918`;
const read = order => ({ data: { order } });
const accepted = { data: { refundCreate: { refund: { id: refundId }, userErrors: [] } } };

// The pending parent and zero-dollar edit are present on paid Shopify B2B orders.
// Synthetic fixtures retain only the structure, with no customer data.
function orderFixture(action = null) {
  const base = { gateway: 'manual', manualPaymentGateway: true, kind: 'SALE', amountSet: money('12.05') };
  const transactions = [
    { ...base, id: pendingId, status: 'PENDING', amountSet: money('19.4'), parentTransaction: null },
    { ...base, id: saleId, status: 'SUCCESS', parentTransaction: { id: pendingId } },
  ];
  const refunds = [{
    id: 'gid://shopify/Refund/76', note: null, totalRefundedSet: money('0.0'),
    transactions: { nodes: [], pageInfo: { hasNextPage: false } },
  }];
  if (action) {
    transactions.push({ ...base, id: creditId, kind: 'REFUND', status: 'SUCCESS', parentTransaction: { id: saleId } });
    refunds.push({
      id: refundId, note: note(action), totalRefundedSet: money('12.05'),
      transactions: { nodes: [{ id: creditId }], pageInfo: { hasNextPage: false } },
    });
  }
  return {
    id: orderGid, name: '#123', test: false, currencyCode: 'USD', presentmentCurrencyCode: 'USD',
    cancelledAt: null, displayFinancialStatus: action ? 'REFUNDED' : 'PAID', refundable: !action,
    currentTotalPriceSet: money('12.05'), totalOutstandingSet: money('0'), totalReceivedSet: money('12.05'),
    totalRefundedSet: money(action ? '12.05' : '0.00'), refunds,
    transactionsCount: { count: transactions.length, precision: 'EXACT' }, transactions,
  };
}

function fakeBridge(...results) {
  const events = [];
  const fetch = async (document, variables, options) => {
    assert.equal(options?.redirect,'error');
    events.push({ type: document.startsWith('mutation') ? 'write' : 'read', document, variables });
    const result = results.shift();
    if (result instanceof Error) throw result;
    return result;
  };
  const beforeWrite = () => { events.push({ type: 'claim' }); return true; };
  return { fetch, beforeWrite, events, steps: () => events.map(e => e.type) };
}

test('preflight accepts a manual sale with or without its pending parent and zero-value edits', async () => {
  const simple = orderFixture();
  simple.transactions.shift();
  simple.transactions[0].parentTransaction = null;
  simple.transactionsCount.count = 1;
  simple.refunds = [];
  for (const order of [simple, orderFixture()]) {
    const bridge = fakeBridge(read(order));
    assert.deepEqual(await preflightShopifyReturn(bridge.fetch, amount), plan);
    assert.deepEqual(bridge.steps(), ['read']);
    assert.deepEqual(bridge.events[0].variables, { id: orderGid });
    assert.match(bridge.events[0].document, /manualPaymentGateway/);
  }
});

test('Shopify test flag is bound to the plan while the same external payment gates apply', async () => {
  const paid = { ...orderFixture(), test: true };
  const refunded = { ...orderFixture('refund'), test: true };
  const bridge = fakeBridge(read(paid), read(paid), accepted, read(refunded));
  const approved = await preflightShopifyReturn(bridge.fetch, amount);
  assert.deepEqual(approved, { ...plan, test: true });
  const input = { ...intent, ...approved, beforeWrite: bridge.beforeWrite };
  assert.deepEqual(await syncShopifyReturn(bridge.fetch, input), proof);
  assert.deepEqual(bridge.steps(), ['read', 'read', 'claim', 'write', 'read']);
  const changed = fakeBridge(read(orderFixture()), read(orderFixture('refund')));
  await assert.rejects(syncShopifyReturn(changed.fetch, input), /changed/);
  await assert.rejects(verifyShopifyReturn(changed.fetch, input), /changed/);
  assert.deepEqual(changed.steps(), ['read', 'read']);
  paid.transactions[1].gateway = 'bogus';
  await assert.rejects(preflightShopifyReturn(fakeBridge(read(paid)).fetch, amount), /manual/);
  await assert.rejects(preflightShopifyReturn(fakeBridge(read({ ...paid, test: null })).fetch, amount), /changed/);
});

for (const action of ['void', 'refund']) {
  test(`${action} records one manual REFUND with a sticky key and verifies the matching transaction`, async () => {
    const bridge = fakeBridge(read(orderFixture()), accepted, read(orderFixture(action)));
    const result = await syncShopifyReturn(bridge.fetch, { ...intent, action, beforeWrite: bridge.beforeWrite });
    assert.deepEqual(result, proof);
    assert.deepEqual(bridge.steps(), ['read', 'claim', 'write', 'read']);
    const write = bridge.events[2];
    assert.match(write.document, /refundCreate\(input: \$input\) @idempotent\(key: \$key\)/);
    assert.deepEqual(write.variables, {
      key: intent.idempotencyKey,
      input: {
        orderId: orderGid, currency: 'USD', notify: false, allowOverRefunding: false, note: note(action),
        transactions: [{ orderId: orderGid, parentId: saleId, kind: 'REFUND', gateway: 'manual', amount: '12.05' }],
      },
    });
  });
}

test('changed payment, other gateways, incomplete reads and prior refunds stop the write before claim', async () => {
  for (const change of [
    o => { o.id += '3'; }, o => { o.name = '#124'; }, o => { o.test = true; },
    o => { delete o.cancelledAt; }, o => { o.cancelledAt = '2026-01-01'; },
    o => { o.displayFinancialStatus = 'PARTIALLY_PAID'; }, o => { o.refundable = false; },
    o => { o.currencyCode = 'CAD'; }, o => { o.presentmentCurrencyCode = 'CAD'; },
    o => { o.currentTotalPriceSet = money('0'); }, o => { o.totalOutstandingSet = money('0.01'); },
    o => { o.totalReceivedSet = money('12.0501'); }, o => { o.totalRefundedSet = money('0.01'); },
    o => { o.totalReceivedSet.presentmentMoney.currencyCode = 'CAD'; },
    o => { o.transactions[1].gateway = 'shopify_payments'; },
    o => { o.transactions[1].manualPaymentGateway = false; },
    o => { o.transactions[1].kind = 'CAPTURE'; }, o => { o.transactions[1].status = 'PENDING'; },
    o => { o.transactions[1].amountSet = money('12.04'); },
    o => { o.transactions[1].id += '1'; }, o => { o.transactions[1].parentTransaction = null; },
    o => { o.transactions[0].status = 'SUCCESS'; }, o => { o.transactions[0].kind = 'REFUND'; },
    o => { o.transactions[0].gateway = 'another'; }, o => { o.transactionsCount.count = 3; },
    o => { o.transactionsCount.precision = 'AT_LEAST'; }, o => { delete o.refunds; },
    o => { o.refunds[0].totalRefundedSet = money('0.01'); },
    o => { o.refunds[0].note = note('refund'); },
    o => { o.refunds[0].transactions.pageInfo.hasNextPage = true; },
    o => { o.refunds[0].transactions.nodes.push({ id: creditId }); },
  ]) {
    const order = orderFixture();
    change(order);
    const bridge = fakeBridge(read(order));
    await assert.rejects(syncShopifyReturn(bridge.fetch, { ...intent, beforeWrite: bridge.beforeWrite }), Error, String(change));
    assert.deepEqual(bridge.steps(), ['read'], String(change));
  }
});

test('plain lists are uncapped and a conflict after 50 legitimate edits still blocks', async () => {
  const order = orderFixture();
  order.refunds = Array.from({ length: 51 }, (_, i) => ({ ...order.refunds[0], id: refundId + i }));
  const bridge = fakeBridge(read(order), read(order));
  assert.deepEqual(await preflightShopifyReturn(bridge.fetch, amount), plan);
  assert.match(bridge.events[0].document, /transactions\s*\{\s*id kind/);
  assert.match(bridge.events[0].document, /refunds\s*\{/);
  order.refunds.at(-1).totalRefundedSet = money('0.01');
  await assert.rejects(syncShopifyReturn(bridge.fetch, { ...intent, beforeWrite: bridge.beforeWrite }), /conflicting/);
  assert.deepEqual(bridge.steps(), ['read', 'read']);
});

test('invalid intent or unclaimed state cannot submit a mutation', async () => {
  for (const patch of [
    { beforeWrite: undefined }, { beforeWrite: () => false }, { beforeWrite: () => 1 },
    { beforeWrite: () => { throw new Error('stale'); } }, { action: 'partial' }, { currency: 'CAD' },
    { amountCents: 0 }, { amountCents: 1205.1 }, { amountCents: Number.MAX_SAFE_INTEGER + 1 },
    { orderGid: '123' }, { test: undefined }, { parentId: undefined }, { helcimTransactionId: 'bad' }, { idempotencyKey: '' },
  ]) {
    const bridge = fakeBridge(read(orderFixture()));
    await assert.rejects(syncShopifyReturn(bridge.fetch, { ...intent, beforeWrite: bridge.beforeWrite, ...patch }));
    assert.ok(bridge.steps().every(step => step === 'read'));
  }
});

test('uncertain writes and malformed responses hold, reconciliation is read-only', async () => {
  for (const response of [
    new Error('sensitive upstream response'), null, {}, { ...accepted, errors: [{ message: 'sensitive' }] },
    { data: { refundCreate: { userErrors: [], refund: null } } },
    { data: { refundCreate: { userErrors: [{ message: 'sensitive' }], refund: { id: refundId } } } },
    { data: { refundCreate: { refund: { id: refundId } } } },
  ]) {
    const bridge = fakeBridge(read(orderFixture()), response, read(orderFixture('refund')));
    await assert.rejects(syncShopifyReturn(bridge.fetch, { ...intent, beforeWrite: bridge.beforeWrite }),
      e => !e.message.includes('sensitive') && !e.cause);
    assert.deepEqual(bridge.steps(), ['read', 'claim', 'write']);
    assert.deepEqual(await verifyShopifyReturn(bridge.fetch, intent), proof);
    assert.deepEqual(bridge.steps(), ['read', 'claim', 'write', 'read']);
  }
});

test('confirmation requires exact note, sale, amount, refund ID, status and transaction ownership', async () => {
  for (const change of [
    o => { o.displayFinancialStatus = 'PARTIALLY_REFUNDED'; }, o => { o.totalRefundedSet = money('0'); },
    o => { o.transactions[2].status = 'PENDING'; }, o => { o.transactions[2].gateway = 'other'; },
    o => { o.transactions[2].parentTransaction.id = pendingId; }, o => { o.transactions[2].amountSet = money('1'); },
    o => { o.refunds[1].note += '0'; }, o => { o.refunds[1].note = note('void'); },
    o => { o.refunds[0].note = note('refund'); },
    o => { o.refunds[1].transactions.nodes[0].id = saleId; }, o => { o.refunds[1].id += '1'; },
    o => { o.refunds[1].totalRefundedSet = money('12.00'); }, o => { o.refunds.pop(); },
  ]) {
    const after = orderFixture('refund');
    change(after);
    const bridge = fakeBridge(read(orderFixture()), accepted, read(after));
    await assert.rejects(syncShopifyReturn(bridge.fetch, { ...intent, beforeWrite: bridge.beforeWrite }), Error, String(change));
    assert.deepEqual(bridge.steps(), ['read', 'claim', 'write', 'read']);
  }
});

test('two requests that observed the same paid state can spend one atomic claim only once', async () => {
  const bridge = fakeBridge(read(orderFixture()), read(orderFixture()), accepted, read(orderFixture('refund')));
  let claims = 0;
  const send = () => syncShopifyReturn(bridge.fetch, { ...intent, beforeWrite: () => ++claims === 1 });
  const results = await Promise.allSettled([send(), send()]);
  assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected']);
  assert.deepEqual(bridge.steps(), ['read', 'read', 'write', 'read']);
});
