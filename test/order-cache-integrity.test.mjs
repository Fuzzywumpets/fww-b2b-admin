// Standalone unit test (no server): order/line-item cache integrity.
//
// Runs against the in-memory MOCK database, because both behaviours under test are DB-layer writes
// that the mock HTTP server never exercises — getOrdersData() short-circuits to the MOCK fixture
// array before it ever reads orders_cache, so an API-level assertion would be a false green.
//
// Covers two money-affecting regressions:
//   H14 — upsertOrderLineItemsCache used to be a bare INSERT OR REPLACE with no unique key it could
//         ever match, so every re-sync of an order APPENDED a second full copy of its lines and the
//         reports page multiplied product revenue by the number of syncs.
//   H15 — the REST orders/* webhook writes lowercase financial_status ('paid') while every cache
//         query compares uppercase ('PAID'), so a webhook-updated order silently dropped out of
//         every status-filtered view and out of the customer unpaid-balance total.

process.env.B2B_ADMIN_MOCK = '1';

const {
  upsertOrderLineItemsCache,
  upsertOrderCache,
  upsertCustomerCache,
  listOrdersFromCache,
  getOutstandingBalanceForCustomer,
  getOrderFromCache,
  getReportsDataFromCache,
  deleteOrderFromCache,
  getOrderShopifyIdsBatch,
  setOrderFinancialStatusInCache,
  default: db,
} = await import('../db.mjs');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (e) { console.log(`  ✗ ${name}\n      ${e.message}`); failed++; }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'Assertion failed'); }
function assertEqual(a, b, msg) { if (a !== b) throw new Error(msg || `Expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }

function countLines(orderId) {
  return db.prepare('SELECT COUNT(*) AS n FROM order_line_items_cache WHERE order_shopify_id = ?').get(orderId).n;
}

// Two lines, as the orders/* webhook hands them over.
function lines() {
  return [
    { line_id: '1', sku: 'COLLAR-1', title: 'Elite Collar', quantity: 2, price: 25, total_discount: 0, vendor: 'Fuzzywumpets' },
    { line_id: '2', sku: 'LEAD-1',   title: 'Elite Lead',   quantity: 1, price: 40, total_discount: 0, vendor: 'Fuzzywumpets' },
  ];
}

console.log('\n── Unit: order + line-item cache integrity (standalone, no server) ──');

// ── H14: line-item duplication ───────────────────────────────────────────────

await test('H14: re-syncing the same order does not duplicate its line items', async () => {
  upsertOrderLineItemsCache('7001', lines());
  assertEqual(countLines('7001'), 2, 'first sync writes exactly the supplied lines');
  upsertOrderLineItemsCache('7001', lines());
  upsertOrderLineItemsCache('7001', lines());
  assertEqual(countLines('7001'), 2, 'a webhook redelivery must REPLACE the line set, not append a second copy');
});

await test('H14: an order edited down to fewer lines leaves no orphan rows', async () => {
  upsertOrderLineItemsCache('7002', lines());
  assertEqual(countLines('7002'), 2);
  upsertOrderLineItemsCache('7002', [lines()[0]]);
  assertEqual(countLines('7002'), 1, 'the removed line must be deleted, not left behind inflating reports');
  const remaining = db.prepare('SELECT sku FROM order_line_items_cache WHERE order_shopify_id = ?').all('7002');
  assertEqual(remaining[0].sku, 'COLLAR-1');
});

await test('H14: re-syncing one order does not touch another order\'s lines', async () => {
  upsertOrderLineItemsCache('7003', lines());
  upsertOrderLineItemsCache('7004', lines());
  upsertOrderLineItemsCache('7003', lines());
  assertEqual(countLines('7004'), 2, 'the DELETE must be scoped to order_shopify_id');
});

await test('H14: an order re-synced twice does not double its product revenue in reports', async () => {
  upsertCustomerCache({ shopify_id: '9100', gid: 'gid://shopify/Customer/9100', email: 'b2b@example.com', display_name: 'Dedupe Co', tags: ['b2b'] });
  upsertOrderCache({
    shopify_id: '7100', gid: 'gid://shopify/Order/7100', name: '#7100',
    customer_shopify_id: '9100', created_at: Date.now(), total_price: 90,
    financial_status: 'PAID',
  });
  upsertOrderLineItemsCache('7100', lines());
  const once = getReportsDataFromCache();
  const collarOnce = once.products.find(p => p.sku === 'COLLAR-1');
  assertEqual(collarOnce.revenue, 50, '2 x $25 = $50');
  assertEqual(collarOnce.units, 2);

  // Exactly what a Shopify webhook redelivery does.
  upsertOrderLineItemsCache('7100', lines());
  const twice = getReportsDataFromCache();
  const collarTwice = twice.products.find(p => p.sku === 'COLLAR-1');
  assertEqual(collarTwice.revenue, 50, 're-sync must NOT double product revenue');
  assertEqual(collarTwice.units, 2, 're-sync must NOT double units sold');
});

// ── H15: financial-status casing ─────────────────────────────────────────────

await test('H15: a lowercase webhook financial_status is stored uppercase', async () => {
  upsertOrderCache({
    shopify_id: '7200', gid: 'gid://shopify/Order/7200', name: '#7200',
    customer_shopify_id: '9100', created_at: Date.now(), total_price: 100,
    // REST webhook payloads are lowercase.
    financial_status: 'paid', fulfillment_status: 'fulfilled',
  });
  const row = getOrderFromCache('7200');
  assertEqual(row.financial_status, 'PAID', 'readers compare uppercase; storing raw lowercase hides the order');
  assertEqual(row.fulfillment_status, 'FULFILLED');
});

await test('H15: a webhook-updated order still matches the paid status filter', async () => {
  const found = listOrdersFromCache({ status: 'paid' }).some(o => o.name === '#7200');
  assert(found, 'order written by a webhook must not vanish from /orders?status=paid');
});

await test('H15: a webhook-updated unpaid order still counts in the customer balance', async () => {
  upsertCustomerCache({ shopify_id: '9200', gid: 'gid://shopify/Customer/9200', email: 'owed@example.com', display_name: 'Owing Co', tags: ['b2b'] });
  upsertOrderCache({
    shopify_id: '7300', gid: 'gid://shopify/Order/7300', name: '#7300',
    customer_shopify_id: '9200', created_at: Date.now(), total_price: 250,
    financial_status: 'pending',
  });
  const bal = getOutstandingBalanceForCustomer('9200');
  assertEqual(bal.count, 1, 'a lowercase-status order must not be dropped from the unpaid sum');
  assertEqual(bal.total, 250);
});

await test('H15: uppercase statuses from the GraphQL sync are unchanged', async () => {
  upsertOrderCache({
    shopify_id: '7400', gid: 'gid://shopify/Order/7400', name: '#7400',
    customer_shopify_id: '9100', created_at: Date.now(), total_price: 10,
    financial_status: 'PARTIALLY_REFUNDED',
  });
  assertEqual(getOrderFromCache('7400').financial_status, 'PARTIALLY_REFUNDED');
});

await test('H15: a null fulfillment_status stays null (unfulfilled orders)', async () => {
  upsertOrderCache({
    shopify_id: '7500', gid: 'gid://shopify/Order/7500', name: '#7500',
    customer_shopify_id: '9100', created_at: Date.now(), total_price: 10,
    financial_status: 'paid', fulfillment_status: null,
  });
  assertEqual(getOrderFromCache('7500').fulfillment_status, null);
});

// ── deleteOrderFromCache: the /orders list must stop showing an order Shopify deleted ──────────

await test('deleteOrderFromCache removes the order row', async () => {
  upsertOrderCache({
    shopify_id: '7600', gid: 'gid://shopify/Order/7600', name: '#7600',
    customer_shopify_id: '9100', created_at: Date.now(), total_price: 40,
    financial_status: 'PENDING',
  });
  assert(getOrderFromCache('7600'), 'sanity: order is cached before deletion');
  deleteOrderFromCache('7600');
  assertEqual(getOrderFromCache('7600'), null, 'a deleted order must not remain in orders_cache');
});

await test('deleteOrderFromCache also removes its cached line items (no orphan rows)', async () => {
  upsertOrderCache({
    shopify_id: '7601', gid: 'gid://shopify/Order/7601', name: '#7601',
    customer_shopify_id: '9100', created_at: Date.now(), total_price: 65,
    financial_status: 'PENDING',
  });
  upsertOrderLineItemsCache('7601', lines());
  assertEqual(countLines('7601'), 2, 'sanity: line items are cached before deletion');
  deleteOrderFromCache('7601');
  assertEqual(countLines('7601'), 0, 'orphaned line-item rows must not survive the order they belong to');
});

await test('deleteOrderFromCache is scoped to one order — it must not touch another order\'s row', async () => {
  upsertOrderCache({
    shopify_id: '7602', gid: 'gid://shopify/Order/7602', name: '#7602',
    customer_shopify_id: '9100', created_at: Date.now(), total_price: 15,
    financial_status: 'PENDING',
  });
  upsertOrderCache({
    shopify_id: '7603', gid: 'gid://shopify/Order/7603', name: '#7603',
    customer_shopify_id: '9100', created_at: Date.now(), total_price: 15,
    financial_status: 'PENDING',
  });
  deleteOrderFromCache('7602');
  assertEqual(getOrderFromCache('7602'), null);
  assert(getOrderFromCache('7603'), 'a sibling order must survive deleting a different order');
});

await test('a deleted order disappears from the /orders list (listOrdersFromCache)', async () => {
  upsertOrderCache({
    shopify_id: '7604', gid: 'gid://shopify/Order/7604', name: '#7604',
    customer_shopify_id: '9100', created_at: Date.now(), total_price: 20,
    financial_status: 'PENDING',
  });
  assert(listOrdersFromCache({}).some(o => o.name === '#7604'), 'sanity: order shows in the list before deletion');
  deleteOrderFromCache('7604');
  assert(!listOrdersFromCache({}).some(o => o.name === '#7604'), 'the order page must stop showing an order once Shopify has deleted it');
});

// ── getOrderShopifyIdsBatch: the reconciliation sweep's paging primitive ────────────────────────

await test('getOrderShopifyIdsBatch pages through the cache deterministically', async () => {
  const before = getOrderShopifyIdsBatch(0, 100000).length;
  upsertOrderCache({ shopify_id: '7700', gid: 'gid://shopify/Order/7700', name: '#7700', created_at: Date.now() });
  upsertOrderCache({ shopify_id: '7701', gid: 'gid://shopify/Order/7701', name: '#7701', created_at: Date.now() });
  const all = getOrderShopifyIdsBatch(0, 100000);
  assertEqual(all.length, before + 2, 'both new rows must appear exactly once across the full page');
  assert(all.includes('7700') && all.includes('7701'));
  const page1 = getOrderShopifyIdsBatch(0, 1);
  const page2 = getOrderShopifyIdsBatch(1, 1);
  assertEqual(page1.length, 1);
  assert(page1[0] !== page2[0], 'consecutive offset pages must not overlap');
});

// ── Mark Paid write-through (2026-10-27) ───────────────────────────────────────────────────────────────────────
// The Orders list is served from orders_cache; the Shopify webhook refreshes it 2-3 s AFTER POST /orders/bulk has
// already redirected. setOrderFinancialStatusInCache is what lets that redirect paint the truth.

function seedPending(id, extra = {}) {
  upsertCustomerCache({ shopify_id: '9100', gid: 'gid://shopify/Customer/9100', email: 'wt@example.com', display_name: 'WT Buyer', tags: ['b2b'], created_at: Date.now() });
  upsertOrderCache({
    shopify_id: id, gid: `gid://shopify/Order/${id}`, name: `#${id}`, customer_shopify_id: '9100',
    created_at: 1_700_000_000_000, processed_at: 1_700_000_000_000, updated_at: 1_700_000_000_000,
    financial_status: 'PENDING', display_financial_status: 'PENDING', fulfillment_status: 'UNFULFILLED', total_price: 66.5, ...extra,
  });
}
const listStatus = (id) => listOrdersFromCache({ q: `#${id}` }).find(o => o.name === `#${id}`)?.displayFinancialStatus;

await test('write-through: the Orders list reads PAID straight after, and nothing else on the row moves', async () => {
  seedPending('7801', { note: 'keep me', tags: 'b2b-portal' });
  const before = db.prepare('SELECT * FROM orders_cache WHERE shopify_id = ?').get('7801');
  assertEqual(listStatus('7801'), 'PENDING');
  assertEqual(setOrderFinancialStatusInCache('7801', 'paid'), 1, 'one row updated; lowercase input is normalised');
  assertEqual(listStatus('7801'), 'PAID', 'listOrdersFromCache reads financial_status first, so this is what the page shows');
  const after = db.prepare('SELECT * FROM orders_cache WHERE shopify_id = ?').get('7801');
  assertEqual(after.display_financial_status, 'PAID');
  assertEqual(after.synced_at, before.synced_at, 'synced_at feeds the "Synced just now" badge: it must keep meaning "refreshed FROM Shopify"');
  assertEqual(after.updated_at, before.updated_at, "updated_at is Shopify's value, not ours");
  for (const col of ['name', 'note', 'tags', 'total_price', 'customer_shopify_id', 'fulfillment_status']) {
    assertEqual(after[col], before[col], `${col} must be untouched (an upsert would have blanked what we do not have)`);
  }
});

await test('write-through: an order absent from the cache is a no-op (never invents a row)', async () => {
  const n = db.prepare('SELECT COUNT(*) AS n FROM orders_cache').get().n;
  assertEqual(setOrderFinancialStatusInCache('does-not-exist', 'PAID'), 0);
  assertEqual(db.prepare('SELECT COUNT(*) AS n FROM orders_cache').get().n, n);
});

await test('write-through: an empty status writes nothing', async () => {
  seedPending('7802');
  assertEqual(setOrderFinancialStatusInCache('7802', ''), 0);
  assertEqual(setOrderFinancialStatusInCache('7802', null), 0);
  assertEqual(listStatus('7802'), 'PENDING');
});

await test('write-through self-heals: the webhook/poller upsert (Shopify truth) overwrites it whole', async () => {
  seedPending('7803');
  setOrderFinancialStatusInCache('7803', 'PAID');
  // Shopify later reports the order as PARTIALLY_PAID - whatever the cache guessed must lose.
  upsertOrderCache({ shopify_id: '7803', gid: 'gid://shopify/Order/7803', name: '#7803', customer_shopify_id: '9100', created_at: 1_700_000_000_000,
    financial_status: 'partially_paid', display_financial_status: 'partially_paid', total_price: 66.5 });
  assertEqual(listStatus('7803'), 'PARTIALLY_PAID');
});

// ── PARTIAL-UPSERT (2026-12-17): orders_cache discount drift on #40382/#40747/#40873/#40818 ──────────
// The poller only knows ORDER_SYNC_FIELDS; the old INSERT OR REPLACE reset every other column to 0/null
// each time an order changed. Absent keys must now keep the cached value; supplied keys (zero included) win.

function fullRow(id, extra = {}) {
  return {
    shopify_id: id, gid: `gid://shopify/Order/${id}`, name: `#${id}`, customer_shopify_id: '9100',
    created_at: 1_700_000_000_000, total_price: 100, subtotal_price: 90, total_tax: 0,
    total_shipping: 12.5, total_discounts: 35.99, total_refunded: 4, channel_name: 'Online Store',
    shipping_address_json: { city: 'Austin' }, customer_phone: '555-0100',
    fulfillments_json: [{ id: 1 }], closed_at: 1_700_000_500_000, financial_status: 'PAID', ...extra,
  };
}
// What syncRecentFromShopify passes when Shopify did not return discount/shipping.
function pollerRow(id, extra = {}) {
  return {
    shopify_id: id, gid: `gid://shopify/Order/${id}`, name: `#${id}`, customer_shopify_id: '9100',
    created_at: 1_700_000_000_000, updated_at: 1_700_000_900_000, processed_at: null, cancelled_at: null,
    financial_status: 'PAID', fulfillment_status: 'FULFILLED', display_financial_status: 'PAID',
    display_fulfillment_status: 'FULFILLED', total_price: 100, subtotal_price: 90, current_total: 100,
    current_subtotal: 90, total_tax: 0, total_discounts: undefined, total_shipping: undefined,
    currency: 'USD', tags: ['b2b'], source_name: 'web', note: null, customer_email: null, ...extra,
  };
}
const row = (id) => db.prepare('SELECT * FROM orders_cache WHERE shopify_id = ?').get(id);

await test('partial upsert: a poller update keeps the backfilled discount, shipping and other unfetched columns', async () => {
  upsertOrderCache(fullRow('7901'));
  upsertOrderCache(pollerRow('7901'));
  const r = row('7901');
  assertEqual(r.total_discounts, 35.99, 'the drift: discount was reset to 0 by the poller');
  assertEqual(r.total_shipping, 12.5);
  assertEqual(r.total_refunded, 4);
  assertEqual(r.channel_name, 'Online Store');
  assertEqual(r.customer_phone, '555-0100');
  assertEqual(r.shipping_address_json, JSON.stringify({ city: 'Austin' }));
  assertEqual(r.fulfillments_json, JSON.stringify([{ id: 1 }]));
  assertEqual(r.closed_at, 1_700_000_500_000, 'closed_at was not supplied, so it stays');
  assertEqual(r.fulfillment_status, 'FULFILLED', 'supplied columns still update');
  assertEqual(r.updated_at, 1_700_000_900_000);
});

await test('partial upsert: a supplied zero discount overwrites (R5 — zero is a value, not "missing")', async () => {
  upsertOrderCache(fullRow('7902'));
  upsertOrderCache(pollerRow('7902', { total_discounts: 0, total_shipping: 0 }));
  assertEqual(row('7902').total_discounts, 0);
  assertEqual(row('7902').total_shipping, 0);
});

await test('partial upsert: a supplied discount replaces a stale cached 0', async () => {
  upsertOrderCache(fullRow('7903', { total_discounts: 0 }));
  upsertOrderCache(pollerRow('7903', { total_discounts: 44.79 }));
  assertEqual(row('7903').total_discounts, 44.79);
});

await test('partial upsert: an explicit null clears a column (e.g. a re-opened order)', async () => {
  upsertOrderCache(fullRow('7904'));
  upsertOrderCache(pollerRow('7904', { closed_at: null, note: null }));
  assertEqual(row('7904').closed_at, null);
});

await test('partial upsert: a new row still gets the old defaults for absent columns', async () => {
  upsertOrderCache({ shopify_id: '7905', gid: 'gid://shopify/Order/7905', name: '#7905', created_at: 1 });
  const r = row('7905');
  assertEqual(r.total_discounts, 0);
  assertEqual(r.currency, 'USD');
  assertEqual(r.tags, '');
  assertEqual(r.current_total, null);
});

await test('partial upsert: synced_at is refreshed on every write', async () => {
  upsertOrderCache(fullRow('7906'));
  db.prepare('UPDATE orders_cache SET synced_at = 1 WHERE shopify_id = ?').run('7906');
  upsertOrderCache(pollerRow('7906'));
  assert(row('7906').synced_at > 1, 'synced_at must move forward');
});

console.log(`\n  ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
