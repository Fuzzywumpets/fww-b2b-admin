import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportEvent } from './fww-logsink.mjs';
// SYNC: page-size constants live in lib/list-truncation.mjs so the SQL LIMIT here and the number
// printed in the /orders + /customers footers (server.mjs) cannot drift apart.
import { ORDERS_LIST_LIMIT, CUSTOMERS_LIST_LIMIT, LEADS_LIST_LIMIT } from './lib/list-truncation.mjs';
// Pure module (no imports, no db): the boot backfill below reuses its legacy-fallback rule + serializer verbatim so the
// frozen copy it writes is exactly what the live-row fallback would have rendered.
import { serializeBackorderedLines, backorderedLinesForPartialInvoice } from './lib/partial-invoice-backorder.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK = process.env.B2B_ADMIN_MOCK === '1';

let db;
if (MOCK) {
  db = new Database(':memory:');
} else {
  // B2B_ADMIN_DATA_DIR overrides the on-disk location of admin.db. Unset (the prod default) this is
  // byte-for-byte the previous behaviour: <repo>/data/admin.db. It exists so a non-MOCK regression
  // test can boot a real (MOCK=false) server against a scratch sqlite file instead of the live DB —
  // test/test-session-guard.test.mjs must exercise the non-MOCK auth branch, and without this it
  // would open and write sessions/audit rows into the production admin.db if ever run on the VPS.
  // DEPENDS: test/test-session-guard.test.mjs sets this; do not remove without updating that suite.
  const DATA_DIR = process.env.B2B_ADMIN_DATA_DIR || path.join(__dirname, 'data');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  db = new Database(path.join(DATA_DIR, 'admin.db'));
}

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
// DEPENDS: lib/return-store.mjs uses this connection for atomic refund claims + the cache write.
import { createReturnStore } from './lib/return-store.mjs';


db.exec(`
  CREATE TABLE IF NOT EXISTS admin_sessions (
    sid TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    display_name TEXT,
    picture TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS admin_audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT,
    before_val TEXT,
    after_val TEXT,
    ts INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS customer_notes (
    customer_id TEXT PRIMARY KEY,
    body TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    updated_by TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS order_internal_notes (
    order_id   TEXT PRIMARY KEY,
    body       TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    updated_by TEXT NOT NULL DEFAULT ''
  );

  -- DEPENDS: server.mjs POST /orders/:id/send-credit-card-invoice uses this as the retry ledger.
  -- A Re:amaze failure must reuse the already-created Helcim invoice instead of billing twice.
  CREATE TABLE IF NOT EXISTS helcim_invoice_map (
    order_id TEXT PRIMARY KEY,
    invoice_id TEXT NOT NULL,
    invoice_number TEXT,
    token TEXT NOT NULL,
    url TEXT NOT NULL,
    amount REAL NOT NULL,
    currency TEXT NOT NULL,
    delivery_status TEXT NOT NULL DEFAULT 'created',
    delivery_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  -- ^ helcim_invoice_map: the paid_* columns (Helcim -> Shopify paid sync) are NOT declared here; migrateHelcimInvoiceMapSchema()
  --   below adds them to fresh and existing DBs alike so the two always end up identical.

  -- DEPENDS: server.mjs acquires this before the non-idempotent Helcim Invoice API POST.
  -- A row is retained when the remote outcome is uncertain so retries cannot create a second bill.
  CREATE TABLE IF NOT EXISTS helcim_invoice_claims (
    order_id TEXT PRIMARY KEY,
    invoice_number TEXT NOT NULL,
    amount_cents INTEGER NOT NULL,
    currency TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  -- DEPENDS: server.mjs must reserve cancellation before the asynchronous Shopify
  -- job. Separate from invoice claims so an invoice unlock cannot clear this hold.
  CREATE TABLE IF NOT EXISTS order_cancel_claims (
    order_id TEXT PRIMARY KEY NOT NULL,
    intent_id TEXT UNIQUE NOT NULL,
    payload_digest TEXT NOT NULL,
    actor TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS dropship_config_cache (
    customer_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    margin_pct REAL NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS admin_settings (
    key TEXT NOT NULL,
    value TEXT NOT NULL DEFAULT '',
    email TEXT NOT NULL DEFAULT '__global__',
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (key, email)
  );

  CREATE TABLE IF NOT EXISTS label_batches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL,
    ts INTEGER NOT NULL,
    template TEXT,
    item_count INTEGER DEFAULT 0,
    total_labels INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS export_batches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL,
    ts INTEGER NOT NULL,
    type TEXT NOT NULL,
    product_count INTEGER DEFAULT 0,
    row_or_image_count INTEGER DEFAULT 0,
    bytes_out_approx INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS leads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE NOT NULL,
    business_name TEXT,
    contact_name TEXT,
    phone TEXT,
    website TEXT,
    business_type TEXT,
    estimated_monthly_volume_usd INTEGER,
    source TEXT,
    source_detail TEXT,
    status TEXT NOT NULL DEFAULT 'new',
    application_data_json TEXT,
    sales_tax_state TEXT,
    sales_tax_id TEXT,
    custom_tags TEXT,
    assigned_to TEXT,
    next_followup_due TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    converted_at INTEGER,
    shopify_customer_id TEXT,
    rejected_reason TEXT
  );

  CREATE TABLE IF NOT EXISTS lead_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lead_id INTEGER REFERENCES leads(id),
    author_email TEXT NOT NULL,
    body TEXT NOT NULL,
    note_type TEXT NOT NULL DEFAULT 'general',
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS lead_status_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lead_id INTEGER REFERENCES leads(id),
    from_status TEXT,
    to_status TEXT NOT NULL,
    note TEXT,
    changed_by TEXT,
    changed_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS backorders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id TEXT NOT NULL,
    line_item_id TEXT NOT NULL,
    line_item_title TEXT,
    quantity INTEGER NOT NULL DEFAULT 0,
    eta_date TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    created_by TEXT,
    notified INTEGER NOT NULL DEFAULT 0,
    UNIQUE(order_id, line_item_id)
  );

  CREATE TABLE IF NOT EXISTS order_edit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id TEXT NOT NULL,
    edited_by TEXT NOT NULL,
    staff_note TEXT,
    changes_json TEXT,
    ts INTEGER NOT NULL
  );

  -- Phase 16H: incremental order-edit action ledger.
  -- The UNIQUE idem_key is the dedupe spine that kills the double-add hazard for id-less
  -- new rows: a committed action is never re-staged — its stored result_json is replayed.
  CREATE TABLE IF NOT EXISTS order_edit_action (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    idem_key TEXT NOT NULL UNIQUE,
    order_id TEXT NOT NULL,
    action TEXT NOT NULL,
    payload_json TEXT,
    result_json TEXT,
    status TEXT NOT NULL,
    edited_by TEXT,
    ts INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_oea_order ON order_edit_action(order_id);

  CREATE TABLE IF NOT EXISTS xero_invoice_map (
    order_id TEXT PRIMARY KEY,
    xero_invoice_id TEXT,
    xero_contact_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    synced_at INTEGER,
    error_text TEXT
  );

  CREATE TABLE IF NOT EXISTS xero_pending_actions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action_type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    retries INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    last_attempt_at INTEGER,
    error_text TEXT
  );

  CREATE TABLE IF NOT EXISTS impersonation_nonces (
    nonce TEXT PRIMARY KEY,
    customer_id TEXT NOT NULL,
    customer_email TEXT,
    customer_display_name TEXT,
    admin_email TEXT NOT NULL,
    read_only INTEGER NOT NULL DEFAULT 1,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS partial_invoices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id TEXT NOT NULL,
    invoice_letter TEXT NOT NULL,
    invoice_type TEXT NOT NULL DEFAULT 'fulfilled_only',
    total REAL NOT NULL DEFAULT 0,
    shipping REAL NOT NULL DEFAULT 0,
    tax REAL NOT NULL DEFAULT 0,
    line_items_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL,
    sent_at INTEGER
  );

  -- Phase 24A + 25A: local cache tables (Shopify mirror for fast queries)

  CREATE TABLE IF NOT EXISTS customers_cache (
    shopify_id TEXT PRIMARY KEY,
    gid TEXT NOT NULL,
    email TEXT,
    first_name TEXT,
    last_name TEXT,
    display_name TEXT,
    company TEXT,
    tags TEXT,
    is_b2b INTEGER,
    amount_spent_total REAL,
    orders_count INTEGER,
    first_order_at INTEGER,
    last_order_at INTEGER,
    default_address_json TEXT,
    created_at INTEGER,
    updated_at INTEGER,
    synced_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_customers_cache_b2b ON customers_cache(is_b2b, amount_spent_total DESC);
  CREATE INDEX IF NOT EXISTS idx_customers_cache_email ON customers_cache(email);
  CREATE INDEX IF NOT EXISTS idx_customers_cache_last_order ON customers_cache(last_order_at DESC);

  CREATE TABLE IF NOT EXISTS orders_cache (
    shopify_id TEXT PRIMARY KEY,
    gid TEXT NOT NULL,
    name TEXT,
    customer_shopify_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER,
    processed_at INTEGER,
    cancelled_at INTEGER,
    closed_at INTEGER,
    financial_status TEXT,
    fulfillment_status TEXT,
    display_financial_status TEXT,
    display_fulfillment_status TEXT,
    total_price REAL,
    subtotal_price REAL,
    total_tax REAL,
    total_shipping REAL,
    total_discounts REAL,
    total_refunded REAL,
    currency TEXT,
    tags TEXT,
    source_name TEXT,
    channel_name TEXT,
    note TEXT,
    shipping_address_json TEXT,
    billing_address_json TEXT,
    customer_email TEXT,
    customer_phone TEXT,
    fulfillments_json TEXT,
    refunds_json TEXT,
    metafields_json TEXT,
    synced_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_orders_cache_customer ON orders_cache(customer_shopify_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_orders_cache_created ON orders_cache(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_orders_cache_status ON orders_cache(financial_status, fulfillment_status);
  CREATE INDEX IF NOT EXISTS idx_orders_cache_source ON orders_cache(source_name);

  CREATE TABLE IF NOT EXISTS order_line_items_cache (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_shopify_id TEXT NOT NULL,
    line_id TEXT,
    variant_shopify_id TEXT,
    product_shopify_id TEXT,
    sku TEXT,
    title TEXT,
    variant_title TEXT,
    quantity INTEGER,
    price REAL,
    total_discount REAL,
    taxable INTEGER,
    vendor TEXT,
    is_fww_vendor INTEGER,
    synced_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_lineitems_cache_order ON order_line_items_cache(order_shopify_id);
  CREATE INDEX IF NOT EXISTS idx_lineitems_cache_sku ON order_line_items_cache(sku);
  CREATE INDEX IF NOT EXISTS idx_lineitems_cache_fww ON order_line_items_cache(is_fww_vendor);

  CREATE TABLE IF NOT EXISTS sync_state (
    resource TEXT PRIMARY KEY,
    last_synced_at INTEGER NOT NULL,
    last_cursor TEXT,
    total_synced INTEGER,
    last_error TEXT,
    last_error_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS products_cache (
    shopify_id TEXT PRIMARY KEY,
    gid TEXT NOT NULL,
    handle TEXT,
    title TEXT,
    vendor TEXT,
    product_type TEXT,
    status TEXT,
    tags TEXT,
    publications_json TEXT,
    variants_json TEXT,
    images_json TEXT,
    created_at INTEGER,
    updated_at INTEGER,
    synced_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_products_cache_vendor ON products_cache(vendor);
  CREATE INDEX IF NOT EXISTS idx_products_cache_status ON products_cache(status);
  CREATE INDEX IF NOT EXISTS idx_products_cache_handle ON products_cache(handle);
`);

// MIGRATION (2026-06-29): orders_cache stores BOTH the frozen original totals (total_price/subtotal_price)
// and the CURRENT post-edit totals (current_total/current_subtotal). Edited orders (e.g. #37639) keep the
// frozen amount in total_price but the LIST must show current_total. These columns are nullable: when null,
// renderOrdersList falls back to the frozen total — so un-resynced and never-edited orders are unaffected.
// Idempotent: PRAGMA reveals existing columns; ALTER only runs for missing ones (safe across restarts).
{
  const cols = new Set(db.prepare(`PRAGMA table_info(orders_cache)`).all().map(c => c.name));
  if (!cols.has('current_total'))    db.exec(`ALTER TABLE orders_cache ADD COLUMN current_total REAL`);
  if (!cols.has('current_subtotal')) db.exec(`ALTER TABLE orders_cache ADD COLUMN current_subtotal REAL`);
}

// MIGRATION (2026-08-04): wholesale applications submitted on fuzzywumpets.com land in the PORTAL's
// wholesale_leads table; this app ingests them into `leads` so staff see them in the tool they
// actually use. Two columns support that:
//   portal_lead_id — the originating portal row. Load-bearing beyond bookkeeping: the portal's
//     /__internal__/leads/:id/invite endpoint is keyed on the PORTAL id, not this table's id, so
//     without this column an ingested lead cannot be turned into an invite at all.
//   fein — the FEDERAL employer id, distinct from the existing sales_tax_id (state resale number).
// Idempotent, same PRAGMA-then-ALTER shape as above.
{
  const cols = new Set(db.prepare(`PRAGMA table_info(leads)`).all().map(c => c.name));
  if (!cols.has('portal_lead_id')) db.exec(`ALTER TABLE leads ADD COLUMN portal_lead_id INTEGER`);
  if (!cols.has('fein'))           db.exec(`ALTER TABLE leads ADD COLUMN fein TEXT`);
}

// MIGRATION (2026-08-09, one-off): de-duplicate order_line_items_cache.
// Until upsertOrderLineItemsCache learned to delete-before-insert (see its CHANGE-GUARD), every
// re-sync of an order APPENDED a fresh full copy of its lines, so getReportsDataFromCache multiplied
// product revenue by the number of times each order had been synced. The code fix stops new
// duplicates; this clears the ones already on disk. Two passes, because they catch different things:
//   1. keep only the newest sync generation per order — upsertOrderLineItemsCache stamps every row of
//      one call with the same synced_at, so MAX(synced_at) per order IS the last complete write. This
//      also drops the orphans left behind when an order was edited down to fewer lines.
//   2. within that generation, keep MAX(id) per (order, line_id) — covers two syncs landing in the
//      same millisecond, which pass 1 cannot separate. Scoped to line_id IS NOT NULL on purpose:
//      SQLite has no natural identity for NULL-line_id rows, and an order legitimately can carry
//      several of them, so collapsing those would delete real lines. Every current writer sets
//      line_id (server.mjs:11491, both backfill scripts), so only pre-historic rows are skipped.
// Guarded by a sync_state marker so it runs once, not on every boot (it is a full table scan).
{
  const MARKER = 'migration:lineitems_dedupe_2026_08_09';
  const done = db.prepare('SELECT 1 FROM sync_state WHERE resource = ?').get(MARKER);
  if (!done) {
    db.transaction(() => {
      db.exec(`
        DELETE FROM order_line_items_cache
        WHERE synced_at < (
          SELECT MAX(x.synced_at) FROM order_line_items_cache x
          WHERE x.order_shopify_id = order_line_items_cache.order_shopify_id
        );
        DELETE FROM order_line_items_cache
        WHERE line_id IS NOT NULL AND id NOT IN (
          SELECT MAX(id) FROM order_line_items_cache WHERE line_id IS NOT NULL
          GROUP BY order_shopify_id, line_id
        );
      `);
      db.prepare('INSERT INTO sync_state (resource, last_synced_at) VALUES (?, ?)').run(MARKER, Date.now());
    })();
  }
}

// MIGRATION (2026-08-11, B2B-1/B2B-2): `leads` has never had address columns, so a lead like
// #3 Hydref K-9 (street address only, no city/state/zip yet) has nowhere to store it -- it
// survived only inside a hand-written note. Adds six nullable TEXT columns: address1, address2,
// city, state, postal_code, country_code. All nullable so existing rows are unaffected and a
// partial address (street only) is a valid, storable state, not an error.
// Idempotent, same PRAGMA-then-ALTER shape as the portal_lead_id/fein migration above.
{
  const cols = new Set(db.prepare(`PRAGMA table_info(leads)`).all().map(c => c.name));
  for (const col of ['address1', 'address2', 'city', 'state', 'postal_code', 'country_code']) {
    if (!cols.has(col)) db.exec(`ALTER TABLE leads ADD COLUMN ${col} TEXT`);
  }
}

// MIGRATION (2026-10-26, backorder hot-fix): backorders used to be a LOCAL flag only (nothing touched
// Shopify). They now carry the snapshot an invoice needs to show units that were REMOVED from the
// Shopify order, plus the bookkeeping to undo that removal. ADDITIVE ONLY, so a rollback to the
// previous code is safe: that code names its INSERT columns explicitly (upsertBackorder), and every
// column added here is nullable or defaulted, so its INSERT/UPDATE statements keep working unchanged.
// Idempotent: PRAGMA reveals the existing columns and ALTER only runs for missing ones.
// DEPENDS: getBackorderedLinesForOrder / claimBackorderRemoval / restoreBackorder below read and write
//   exactly these names; test/backorder-migration.test.mjs asserts the set. Do NOT also add them to the
//   CREATE TABLE above — one source of truth (this list) keeps a fresh DB and a migrated DB identical.
// claim_prior_qty is the one column beyond the agreed contract: the Shopify quantity observed
//   immediately before an in-flight 'applying'/'restoring' write, so an interrupted write (process death
//   between the Shopify commit and our status flip) can be reconciled against Shopify instead of guessed.
const BACKORDER_ADDED_COLUMNS = [
  ['variant_id', 'TEXT'],
  ['sku', 'TEXT'],
  ['variant_title', 'TEXT'],
  ['unit_price', 'TEXT'],                              // decimal string, e.g. '14.00' — B2B price actually on the line
  ['currency', 'TEXT'],
  ['shopify_removed_qty', 'INTEGER NOT NULL DEFAULT 0'], // 0 = legacy flag-only row: nothing was removed from Shopify
  ['restored_at', 'INTEGER'],
  ['claim_prior_qty', 'INTEGER'],
  ['taxable', 'INTEGER'],                              // the line's Shopify taxable flag at flag time (1/0); NULL = unknown/legacy -> Undo re-adds a custom line non-taxable
];
export function migrateBackordersSchema(database) {
  const cols = new Set(database.prepare(`PRAGMA table_info(backorders)`).all().map(c => c.name));
  for (const [name, ddl] of BACKORDER_ADDED_COLUMNS) {
    if (!cols.has(name)) database.exec(`ALTER TABLE backorders ADD COLUMN ${name} ${ddl}`);
  }
}
migrateBackordersSchema(db);

// MIGRATION (2026-10-27, Helcim -> Shopify paid sync): the payment-sync state lives on the existing helcim_invoice_map ledger row,
// one row per order, so it cannot drift from the invoice it describes. ADDITIVE ONLY and every column nullable, so a rollback to the
// previous release is safe: its explicit-column INSERT/UPDATE statements never name these, and it never reads them.
// Idempotent: PRAGMA reveals the existing columns and ALTER only runs for missing ones.
// DEPENDS: claimHelcimPaymentSync / setHelcimPaymentState / listHelcimInvoicesForPaymentSync below and lib/helcim-reconcile.mjs read and
//   write exactly these names; test/helcim-paid-migration.test.mjs asserts the set. Do NOT also add them to the CREATE TABLE above.
//   paid_state is NULL (never confirmed paid) | 'syncing' (claimed by a running sync) | 'paid_synced' | 'already_paid' |
//   'needs_review' | 'error' — HELCIM_PAYMENT_STATES below is the one allow-list.
const HELCIM_PAID_ADDED_COLUMNS = [
  ['paid_state', 'TEXT'],
  ['paid_amount', 'REAL'],        // what Helcim says was collected, set when the payment is recorded
  ['helcim_status', 'TEXT'],      // last Helcim invoice status seen (DUE / PAID / ...), informational
  ['paid_checked_at', 'INTEGER'], // epoch ms of the last check; doubles as the claim timestamp while paid_state = 'syncing'
  ['paid_synced_at', 'INTEGER'],  // epoch ms the order was marked paid (or found already paid)
  ['paid_note', 'TEXT'],          // needs_review / error / already_paid reason shown to staff (never a URL or token)
];
export function migrateHelcimInvoiceMapSchema(database) {
  const cols = new Set(database.prepare(`PRAGMA table_info(helcim_invoice_map)`).all().map(c => c.name));
  for (const [name, ddl] of HELCIM_PAID_ADDED_COLUMNS) {
    if (!cols.has(name)) database.exec(`ALTER TABLE helcim_invoice_map ADD COLUMN ${name} ${ddl}`);
  }
}
migrateHelcimInvoiceMapSchema(db);

// MIGRATION (2026-10-26, lettered-invoice backorders hot-fix): a lettered partial invoice is a frozen
// snapshot (partial_invoices.line_items_json), so the backordered units it must show — units REMOVED from the
// Shopify order, parked in `backorders` — are frozen with it, in this one new column. ADDITIVE ONLY and
// nullable, so a rollback to the previous release is safe: that code names its INSERT columns explicitly
// (createPartialInvoice) and never reads the column, and a row it writes simply leaves it NULL.
//   NULL     = LEGACY snapshot (issued before this column existed, or by a rolled-back previous release). Every NULL
//              row is FROZEN at boot by backfillPartialInvoiceBackordered below, so after the first start of this
//              release NULL only exists transiently (a rolled-back release writing letters). The renderers' fallback
//              to the live pending rows (lib/partial-invoice-backorder.mjs) is therefore a DEFENSIVE path only.
//   '[]'     = a snapshot with nothing backordered at its creation. It is NOT the same as NULL: it freezes
//              "none", so a unit backordered LATER can never appear on an invoice already issued.
//   '[{..}]' = the snapshot's backordered lines, as written by serializeBackorderedLines().
// Idempotent: PRAGMA reveals the existing columns and ALTER only runs when the column is missing; the backfill only
// ever touches rows that are still NULL.
// DEPENDS: createPartialInvoice below writes it; server.mjs (POST/GET /orders/:id/partial-invoice*, GET
//   /orders/:id/invoice?letter=) reads it through lib/partial-invoice-backorder.mjs. Not added to the CREATE
//   TABLE above on purpose — one source of truth (this list) keeps a fresh DB and a migrated DB identical;
//   test/partial-invoice-migration.test.mjs asserts it.
export function migratePartialInvoicesSchema(database) {
  const cols = new Set(database.prepare(`PRAGMA table_info(partial_invoices)`).all().map(c => c.name));
  if (!cols.has('backordered_json')) database.exec(`ALTER TABLE partial_invoices ADD COLUMN backordered_json TEXT`);
  // The backfill is DATA, the ALTER above is SCHEMA: a failure here must not take the whole staff app down at boot. It
  // rolls back as one unit (rows stay NULL, the defensive live-row fallback keeps rendering them as before) and is
  // retried on the next start; the error is loud so it is never silent.
  try {
    const n = backfillPartialInvoiceBackordered(database);
    if (n) console.log(`[migrate] partial_invoices.backordered_json: froze the backordered lines of ${n} already-issued lettered invoice(s)`);
  } catch (e) {
    console.error(`[migrate] partial_invoices.backordered_json BACKFILL FAILED (rolled back, retried next start; issued letters fall back to live backorder rows meanwhile): ${e && e.stack ? e.stack : e}`);
  }
}

// WHAT: freezes the backordered lines of every ALREADY-ISSUED lettered invoice that has no stored copy yet
//   (backordered_json IS NULL), by computing exactly what the legacy fallback would render for it TODAY and storing
//   that. Returns the number of rows written.
// WHY: until this ran, a letter issued before the column existed (e.g. order #39875's letter B, created after three
//   backorders) was rebuilt from the LIVE backorders table on every render, so a later Undo, fulfil or re-flag would
//   change or remove an issued invoice's struck rows. An issued invoice must not change after the fact.
// CHANGE-GUARD: the rows come from backorderedLinesForPartialInvoice (the SAME rule the renderers use for NULL: the
//   pending, shopify_removed_qty > 0 rows with created_at <= the snapshot's created_at; unplaceable ones omitted) and
//   are stored with serializeBackorderedLines (the SAME shape the create route stores). '[]' is stored when there are
//   none, so a snapshot is never recomputed. Do not re-derive either rule here.
// INVARIANT(S): ONE transaction (all rows or none). Idempotent: the SELECT and the UPDATE both require
//   backordered_json IS NULL, so a second run finds nothing and a stored copy is never overwritten. A run after a
//   rollback to the previous release only freezes the letters that release wrote (they are NULL again).
// DEPENDS: selectBackorderedLines (below) — the one reader of the backorders table, shared with
//   getBackorderedLinesForOrder; the backorders columns it reads are added by migrateBackordersSchema, which runs first.
export function backfillPartialInvoiceBackordered(database) {
  return database.transaction(() => {
    const legacy = database.prepare('SELECT id, order_id, created_at FROM partial_invoices WHERE backordered_json IS NULL ORDER BY id').all();
    if (!legacy.length) return 0;
    // No backorders table / no removed-units column (a schema older than the backorder hot-fix) = nothing was ever removed.
    const bcols = new Set(database.prepare(`PRAGMA table_info(backorders)`).all().map(c => c.name));
    const canRead = bcols.has('shopify_removed_qty') && bcols.has('status');
    const liveByOrder = new Map();
    const set = database.prepare('UPDATE partial_invoices SET backordered_json = ? WHERE id = ? AND backordered_json IS NULL');
    let written = 0;
    for (const inv of legacy) {
      if (!liveByOrder.has(inv.order_id)) liveByOrder.set(inv.order_id, canRead ? selectBackorderedLines(database, inv.order_id) : []);
      const rows = backorderedLinesForPartialInvoice(inv, () => liveByOrder.get(inv.order_id));
      written += set.run(serializeBackorderedLines(rows), inv.id).changes;
    }
    return written;
  })();
}
migratePartialInvoicesSchema(db);

export default db;

export function createSession(sid, email, displayName, picture) {
  const now = Date.now();
  const expires = now + 7 * 24 * 60 * 60 * 1000;
  db.prepare(`
    INSERT OR REPLACE INTO admin_sessions (sid, email, display_name, picture, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(sid, email, displayName || email, picture || '', now, expires);
}

export function getSession(sid) {
  if (!sid) return null;
  const row = db.prepare('SELECT * FROM admin_sessions WHERE sid = ?').get(sid);
  if (!row) return null;
  if (row.expires_at < Date.now()) {
    db.prepare('DELETE FROM admin_sessions WHERE sid = ?').run(sid);
    return null;
  }
  return row;
}

export function deleteSession(sid) {
  db.prepare('DELETE FROM admin_sessions WHERE sid = ?').run(sid);
}

export function auditLog(email, action, target, before, after) {
  const ts = Date.now();
  db.prepare(`
    INSERT INTO admin_audit_log (email, action, target, before_val, after_val, ts)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    email,
    action,
    target ?? null,
    before !== undefined && before !== null ? JSON.stringify(before) : null,
    after !== undefined && after !== null ? JSON.stringify(after) : null,
    ts
  );
  // Forward the structured audit event to the error-sink (additive, best-effort).
  // reportEvent() never throws and returns immediately, so it cannot block or
  // break the local DB write above.
  try {
    reportEvent({
      kind: 'audit',
      severity: 'info',
      app: 'fww-b2b-admin',
      actor: email ?? null,
      action,
      target: target ?? null,
      message: `audit: ${action}`,
      ts,
    });
  } catch (_) { /* never let audit-forward affect the write */ }
}

// WHAT: returns the one Helcim invoice created for an order, including the private online-view token needed for delivery retries.
// CHANGE-GUARD: this is operational state, not customer-facing data; never expose the row wholesale through an HTTP response or audit log.
// INVARIANT(S): one row per Shopify order gid.
export function getHelcimInvoiceMap(orderId) {
  return db.prepare('SELECT * FROM helcim_invoice_map WHERE order_id = ?').get(String(orderId)) || null;
}

// Both paths take SQLite's writer lock before reading competing claims. A stale
// order read, another connection or a restart cannot reopen an accepted job.
// DEPENDS: server.mjs permits only a non-refunding cancellation after a verified return.
export function hasCancellation(orderId) {
  return !!db.prepare('SELECT 1 FROM order_cancel_claims WHERE order_id = ?').get(orderId);
}

export const claimCancellation = db.transaction((orderId, { refund, actor, intent, digest }) => {
  if (hasCancellation(orderId)) return 'held';
  const receipt = cardReturns.get(orderId);
  if (getHelcimInvoiceClaim(orderId) ||
      ((getHelcimInvoiceMap(orderId) || receipt) && (refund || receipt?.phase !== 'complete'))) {
    return 'invoice';
  }
  db.prepare(`INSERT INTO order_cancel_claims (order_id,intent_id,payload_digest,actor,created_at)
    VALUES (?,?,?,?,?)`).run(orderId, intent, digest, actor, Date.now());
  return 'claimed';
}).immediate;

// Release only on explicit Shopify rejection with no job. Never on timeout.
export function releaseRejectedCancellation(orderId, intent) {
  if (db.prepare('DELETE FROM order_cancel_claims WHERE order_id=? AND intent_id=?')
    .run(orderId, intent).changes !== 1) throw new Error('Cancellation claim changed.');
}

// DEPENDS: invoice creation and cancellation are mutually exclusive. The existing
// low-level claim primitive is also used by fixtures to exercise claim consumption.
export const claimNewPayableInvoice = db.transaction((orderId, metadata) => {
  if (hasCancellation(orderId) || getHelcimInvoiceMap(orderId) || cardReturns.get(orderId)) {
    return { acquired: false };
  }
  return claimHelcimInvoiceCreation(orderId, metadata);
}).immediate;

// WHAT: durably elects one caller to perform an Invoice API POST for an order.
// CHANGE-GUARD: Invoice API creation has no documented idempotency header; never replace this with
// an in-memory lock, and never clear a claim after a timeout/network/5xx outcome.
// INVARIANT(S): INSERT OR IGNORE plus the primary key makes concurrent double-submit single-winner.
// `now` exists only so the MOCK test hook (server.mjs POST /__test__/helcim-claim/:id) can seed an old, stuck claim.
export function claimHelcimInvoiceCreation(orderId, { invoiceNumber, amountCents, currency }, { now = Date.now() } = {}) {
  const result = db.prepare(`
    INSERT OR IGNORE INTO helcim_invoice_claims
      (order_id, invoice_number, amount_cents, currency, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(String(orderId), String(invoiceNumber), Number(amountCents), String(currency), now, now);
  return {
    acquired: result.changes === 1,
    claim: db.prepare('SELECT * FROM helcim_invoice_claims WHERE order_id = ?').get(String(orderId)) || null,
  };
}

// WHAT: the creation claim for an order, or null. A claim with no helcim_invoice_map row means an invoice POST is running or
//   ended with an uncertain outcome; the order page shows it as a lock strip with the staff unlock below.
// CHANGE-GUARD: read-only; the row holds no token or URL, but callers still render only the label, amount and time.
export function getHelcimInvoiceClaim(orderId) {
  return db.prepare('SELECT * FROM helcim_invoice_claims WHERE order_id = ?').get(String(orderId)) || null;
}

// WHAT: staff unlock ("I checked Helcim, unlock", POST /orders/:id/release-helcim-claim): deletes the claim ONLY if it is
//   the exact one the staff member was shown (same created_at), so a newer claim taken after the page rendered survives.
// CHANGE-GUARD: never call this from an automatic path. It is the human override of the "never clear an ambiguous claim"
//   rule above: the person has checked Helcim and found no invoice. Returns true only when a row was deleted.
// DEPENDS: server.mjs POST /orders/:id/release-helcim-claim (age, confirmation and no-ledger checks happen there first).
export function releaseCheckedHelcimInvoiceClaim(orderId, createdAt) {
  return db.prepare('DELETE FROM helcim_invoice_claims WHERE order_id = ? AND created_at = ?')
    .run(String(orderId), Number(createdAt)).changes === 1;
}

// WHAT: releases a creation claim only after a definitive rejection proves Helcim did not create an invoice.
// INVARIANT(S): callers must retain the claim for every ambiguous mutating outcome.
export function releaseHelcimInvoiceClaim(orderId) {
  return db.prepare('DELETE FROM helcim_invoice_claims WHERE order_id = ?').run(String(orderId)).changes === 1;
}

// DEPENDS: the same generation shown on the checked-unlock form protects
// delayed replies. Never consume or overwrite another worker's newer claim.
export const finishClaimedInvoice = db.transaction((orderId, createdAt, invoice) => {
  if (getHelcimInvoiceClaim(orderId)?.created_at !== createdAt ||
      hasCancellation(orderId) || getHelcimInvoiceMap(orderId)) {
    throw new Error('Invoice ownership changed while waiting for Helcim.');
  }
  return upsertHelcimInvoiceMap(orderId, invoice);
}).immediate;

// WHAT: persists a newly created Helcim invoice before attempting customer-email delivery, allowing a failed delivery to be retried without creating another invoice.
// CHANGE-GUARD: order_id is the conflict key; updates preserve created_at and replace only the current Helcim invoice metadata.
//   Replacing the invoice also CLEARS the paid_* sync state: a paid/synced verdict belongs to one invoice and must never carry over to
//   a different one (today's route only inserts when no row exists, so this is a guard for a future caller).
// INVARIANT(S): caller supplies a validated Helcim invoiceId, token, URL, positive amount, and USD/CAD currency.
export function upsertHelcimInvoiceMap(orderId, invoice) {
  const now = Date.now();
  db.transaction(() => {
    db.prepare(`
      INSERT INTO helcim_invoice_map
        (order_id, invoice_id, invoice_number, token, url, amount, currency, delivery_status, delivery_error, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'created', NULL, ?, ?)
      ON CONFLICT(order_id) DO UPDATE SET
        invoice_id=excluded.invoice_id, invoice_number=excluded.invoice_number, token=excluded.token,
        url=excluded.url, amount=excluded.amount, currency=excluded.currency,
        delivery_status='created', delivery_error=NULL, updated_at=excluded.updated_at,
        paid_state=NULL, paid_amount=NULL, helcim_status=NULL, paid_checked_at=NULL, paid_synced_at=NULL, paid_note=NULL
    `).run(String(orderId), String(invoice.invoiceId), invoice.invoiceNumber || null, String(invoice.token),
      String(invoice.url), Number(invoice.amount), String(invoice.currency), now, now);
    // SYNC: helcim_invoice_claims is consumed atomically with the retry-ledger write so there is no
    // window where a successful remote create can be followed by a second local winner.
    // (reconcile 2026-11-08: main's claim transaction + production's paid_* reset for a replaced invoice.)
    db.prepare('DELETE FROM helcim_invoice_claims WHERE order_id = ?').run(String(orderId));
  })();
  return getHelcimInvoiceMap(orderId);
}

// WHAT: records whether the Portal/Re:amaze handoff delivered the stored Helcim invoice link.
// CHANGE-GUARD: status is constrained here because SQLite has no CHECK on the existing production table migration.
// INVARIANT(S): does not alter invoice identity, amount, token, or URL.
export function setHelcimInvoiceDelivery(orderId, status, error = null) {
  if (!['sent', 'delivery_failed'].includes(status)) throw new TypeError('Invalid Helcim invoice delivery status');
  db.prepare('UPDATE helcim_invoice_map SET delivery_status = ?, delivery_error = ?, updated_at = ? WHERE order_id = ?')
    .run(status, error ? String(error).slice(0, 500) : null, Date.now(), String(orderId));
  return getHelcimInvoiceMap(orderId);
}

// ── Helcim -> Shopify paid sync ledger (see lib/helcim-reconcile.mjs) ─────────────────────────────────────────
// SYNC: HELCIM_PAYMENT_STATES — lib/helcim-reconcile.mjs writes exactly these via setHelcimPaymentState; server.mjs renders them
//   on the order page (helcimPaymentStatusLine); test/helcim-paid-migration.test.mjs pins the set.
export const HELCIM_PAYMENT_STATES = ['syncing', 'paid_synced', 'already_paid', 'needs_review', 'error'];
const HELCIM_PAYMENT_PATCH_COLUMNS = ['paid_state', 'paid_amount', 'helcim_status', 'paid_checked_at', 'paid_synced_at', 'paid_note'];

// WHAT: atomically takes the right to run ONE payment sync for an order: NULL / needs_review / error -> 'syncing', or a 'syncing'
//   claim older than staleMs (an interrupted sync) is taken over. Returns true only for the single caller that won.
// CHANGE-GUARD: one UPDATE ... WHERE is the whole lock (SQLite serialises writers), so the poller and a staff click can never both
//   mutate Shopify for the same order. paid_synced / already_paid rows are never claimable: they are finished.
// INVARIANT(S): the claim stamps paid_checked_at = nowMs, which is also how staleness is measured; never throws on a missing row (false).
export function claimHelcimPaymentSync(orderId, nowMs, staleMs) {
  const result = db.prepare(`
    UPDATE helcim_invoice_map SET paid_state = 'syncing', paid_checked_at = ?
    WHERE order_id = ? AND (
      paid_state IS NULL OR paid_state IN ('needs_review', 'error')
      OR (paid_state = 'syncing' AND (paid_checked_at IS NULL OR paid_checked_at < ?))
    )
  `).run(Number(nowMs), String(orderId), Number(nowMs) - Number(staleMs));
  return result.changes === 1;
}

// WHAT: records the outcome of a payment sync on the ledger row. Only the six paid_* columns can be written, and paid_state must be
//   null or one of HELCIM_PAYMENT_STATES.
// CHANGE-GUARD: the column names interpolated into the SQL come ONLY from HELCIM_PAYMENT_PATCH_COLUMNS (never from the patch keys);
//   an unknown key throws instead of being ignored, so a typo cannot silently skip a state write. Invoice identity, amount, token and
//   URL are unreachable from here. paid_note is capped at 500 chars.
// INVARIANT(S): does not touch updated_at/delivery_*: those describe the invoice email, not the payment.
export function setHelcimPaymentState(orderId, patch) {
  const keys = Object.keys(patch || {});
  if (!keys.length) throw new TypeError('Empty Helcim payment state patch');
  for (const key of keys) {
    if (!HELCIM_PAYMENT_PATCH_COLUMNS.includes(key)) throw new TypeError(`Unknown Helcim payment column: ${key}`);
  }
  if ('paid_state' in patch && patch.paid_state !== null && !HELCIM_PAYMENT_STATES.includes(patch.paid_state)) {
    throw new TypeError(`Invalid Helcim payment state: ${patch.paid_state}`);
  }
  const values = keys.map((key) => {
    const v = patch[key];
    if (v === null || v === undefined) return null;
    if (key === 'paid_note') return String(v).slice(0, 500);
    if (key === 'helcim_status' || key === 'paid_state') return String(v);
    return Number(v);
  });
  db.prepare(`UPDATE helcim_invoice_map SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE order_id = ?`)
    .run(...values, String(orderId));
  return getHelcimInvoiceMap(orderId);
}

// How far back, and how often, the BACKGROUND poller re-checks an unpaid invoice. A manual "Check Helcim payment" click ignores both.
// A fresh invoice is the likely-to-be-paid one, so it is polled often; an older one hourly; one older than the horizon is left to staff.
export const HELCIM_POLL_FRESH_MS = 4 * 60 * 1000;
export const HELCIM_POLL_AGED_MS = 60 * 60 * 1000;
export const HELCIM_POLL_AGED_AFTER_MS = 3 * 24 * 60 * 60 * 1000;
export const HELCIM_POLL_HORIZON_MS = 90 * 24 * 60 * 60 * 1000;

// WHAT: the ledger rows the poller should check now, least-recently-checked first (never-checked rows first), at most `limit`.
// CHANGE-GUARD: only paid_state NULL / 'error' / an expired 'syncing' claim are polled. needs_review is deliberately NOT polled: it
//   needs a human, and re-polling it forever would just re-flag it; staff re-check it from the order page after fixing the cause.
//   paid_synced / already_paid are finished. delivery_status is not filtered: a delivery_failed email may still have reached the
//   customer, so the invoice can be paid anyway.
// INVARIANT(S): read-only; returns plain rows (order_id first) for syncAllHelcimPayments, which re-claims each one atomically.
export function listHelcimInvoicesForPaymentSync({ limit = 20, nowMs = Date.now(), staleMs = 10 * 60 * 1000 } = {}) {
  return db.prepare(`
    SELECT order_id, invoice_id, paid_state, paid_checked_at, created_at FROM helcim_invoice_map
    WHERE created_at >= @horizon
      AND (paid_state IS NULL OR paid_state = 'error' OR (paid_state = 'syncing' AND (paid_checked_at IS NULL OR paid_checked_at < @stale)))
      AND (paid_checked_at IS NULL OR paid_checked_at <= @now - (CASE WHEN created_at < @agedBefore THEN @agedGap ELSE @freshGap END))
    ORDER BY COALESCE(paid_checked_at, 0) ASC, created_at ASC
    LIMIT @limit
  `).all({
    now: nowMs, stale: nowMs - staleMs, horizon: nowMs - HELCIM_POLL_HORIZON_MS,
    agedBefore: nowMs - HELCIM_POLL_AGED_AFTER_MS, agedGap: HELCIM_POLL_AGED_MS, freshGap: HELCIM_POLL_FRESH_MS,
    limit: Math.max(1, Math.min(100, Math.floor(Number(limit)) || 20)),
  });
}

export function getCustomerNotes(customerId) {
  return db.prepare('SELECT * FROM customer_notes WHERE customer_id = ?').get(customerId) || null;
}

export function setCustomerNotes(customerId, body, email) {
  db.prepare(`
    INSERT OR REPLACE INTO customer_notes (customer_id, body, updated_at, updated_by)
    VALUES (?, ?, ?, ?)
  `).run(customerId, body, Date.now(), email);
}

// Order-level INTERNAL note (staff-only) — never synced to Shopify, never on the invoice.
export function getOrderInternalNote(orderId) {
  return db.prepare('SELECT * FROM order_internal_notes WHERE order_id = ?').get(String(orderId)) || null;
}
export function setOrderInternalNote(orderId, body, email) {
  db.prepare(`
    INSERT OR REPLACE INTO order_internal_notes (order_id, body, updated_at, updated_by)
    VALUES (?, ?, ?, ?)
  `).run(String(orderId), String(body).slice(0, 4000), Date.now(), email || '');
}

// WHAT: add ONE line under whatever staff already wrote in the Admin-only order note (used by Mark Paid to leave its
//   "marked paid manually" breadcrumb). Returns 1 when a line was written, 0 for a blank line.
// CHANGE-GUARD: setOrderInternalNote cuts at 4000 chars FROM THE END, which would silently drop the newest line, so
//   when the note would pass the cap the OLDEST whole lines are dropped instead and the new line always survives.
// INVARIANT(S): never replaces existing text; read + write happen in one synchronous tick (better-sqlite3), so two
//   appends cannot interleave; updated_by becomes the appender (the same as any other edit of the note).
export function appendOrderInternalNote(orderId, line, email) {
  const add = String(line ?? '').trim();
  if (!add) return 0;
  const MAX = 4000;
  const current = (getOrderInternalNote(orderId)?.body || '').replace(/\s+$/, '');
  let body = current ? `${current}\n${add}` : add;
  if (body.length > MAX) {
    body = body.slice(body.length - MAX);
    const nl = body.indexOf('\n');                       // start on a line boundary, not mid-line
    if (nl !== -1 && nl < body.length - 1) body = body.slice(nl + 1);
  }
  setOrderInternalNote(orderId, body, email);
  return 1;
}

export function getDropshipCache(customerId) {
  return db.prepare('SELECT * FROM dropship_config_cache WHERE customer_id = ?').get(customerId) || null;
}

export function setDropshipCache(customerId, enabled, marginPct) {
  db.prepare(`
    INSERT OR REPLACE INTO dropship_config_cache (customer_id, enabled, margin_pct, updated_at)
    VALUES (?, ?, ?, ?)
  `).run(customerId, enabled ? 1 : 0, Number(marginPct) || 0, Date.now());
}

export function getSetting(key, email = '__global__') {
  const row = db.prepare('SELECT value FROM admin_settings WHERE key = ? AND email = ?').get(key, email);
  return row ? row.value : null;
}

export function setSetting(key, value, email = '__global__') {
  db.prepare(`
    INSERT OR REPLACE INTO admin_settings (key, value, email, updated_at)
    VALUES (?, ?, ?, ?)
  `).run(key, String(value), email, Date.now());
}

export function getGlobalSettings() {
  const rows = db.prepare("SELECT key, value FROM admin_settings WHERE email = '__global__'").all();
  return Object.fromEntries(rows.map(r => [r.key, r.value]));
}

export function getAuditLog({ limit = 100, offset = 0 } = {}) {
  return db.prepare(`
    SELECT * FROM admin_audit_log ORDER BY ts DESC LIMIT ? OFFSET ?
  `).all(limit, offset);
}

export function getAuditLogCount() {
  return db.prepare('SELECT COUNT(*) as n FROM admin_audit_log').get().n;
}

export function logLabelBatch(email, template, itemCount, totalLabels) {
  db.prepare(`INSERT INTO label_batches (email, ts, template, item_count, total_labels) VALUES (?, ?, ?, ?, ?)`)
    .run(email, Date.now(), template, itemCount, totalLabels);
}

export function logExportBatch(email, type, productCount, rowOrImageCount, bytesOutApprox) {
  db.prepare(`INSERT INTO export_batches (email, ts, type, product_count, row_or_image_count, bytes_out_approx) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(email, Date.now(), type, productCount, rowOrImageCount, bytesOutApprox || 0);
}

// ── Wholesale leads ────────────────────────────────────────────────────────────

// WHAT: inserts a new lead. Accepts the six address columns and sales_tax_id/sales_tax_state in
//   addition to the original field set -- before B2B-1/B2B-2 these existed on the table (or didn't
//   exist at all, for the address columns) but were never writable here, so a manually-created lead
//   could never carry a tax ID or an address (the concrete Hydref K-9 bug -- see HANDOFF-2026-08-11).
// CHANGE-GUARD: the column list here must stay a superset of updateLead()'s `allowed` array below --
//   both are the write surface for `leads` and both were missing these columns before this change.
export function createLead(fields) {
  const now = Date.now();
  const r = db.prepare(`
    INSERT INTO leads (email, business_name, contact_name, phone, website, business_type,
      estimated_monthly_volume_usd, source, source_detail, status, custom_tags,
      assigned_to, next_followup_due, address1, address2, city, state, postal_code,
      country_code, sales_tax_id, sales_tax_state, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    fields.email, fields.business_name || null, fields.contact_name || null,
    fields.phone || null, fields.website || null, fields.business_type || null,
    fields.estimated_monthly_volume_usd ? parseInt(fields.estimated_monthly_volume_usd, 10) : null,
    fields.source || null, fields.source_detail || null,
    fields.custom_tags || null, fields.assigned_to || null,
    fields.next_followup_due || null,
    fields.address1 || null, fields.address2 || null, fields.city || null,
    fields.state || null, fields.postal_code || null, fields.country_code || null,
    fields.sales_tax_id || null, fields.sales_tax_state || null,
    now, now
  );
  return r.lastInsertRowid;
}

// WHAT: best-effort parse of the portal's free-text `row.address` ("City, ST 12345" or "City, ST")
//   into the structured location columns (city/state/postal_code). Never guesses country -- see
//   HANDOFF-2026-08-11 D1/validation: order #38656 shipped to Auckland NZ marked "United States"
//   from exactly this kind of silent default, so an address with no explicit country stays flagged
//   incomplete rather than assumed US.
// CHANGE-GUARD: deliberately CONSERVATIVE -- only fills fields it can match with a real US state
//   code, and never touches address1 (the portal's `address` column is documented as city/state/zip
//   only, not a street). A non-matching string parses to all-null; the raw text is never lost
//   either way because it also survives verbatim in application_data_json below.
// INVARIANT(S): pure function, no I/O; returns {city, state, postal_code} with null for any field it
//   isn't confident about.
const US_STATE_CODES = new Set([
  'AL','AK','AZ','AR','CA','CO','CT','DE','DC','FL','GA','HI','ID','IL','IN','IA','KS','KY','LA',
  'ME','MD','MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ','NM','NY','NC','ND','OH','OK','OR',
  'PA','RI','SC','SD','TN','TX','UT','VT','VA','WA','WV','WI','WY',
]);
// Parses BOTH shapes the portal's single free-text `address` column can hold, because the storefront
// form changed underneath it:
//   OLD  "Downers Grove, IL 60516"                     — one box labelled "City/State/Zip"
//   NEW  "5734 Woodward Ave, Downers Grove, IL 60516"  — Street/City/State/ZIP composed by the form
// CHANGE-GUARD: the first version only understood the OLD shape and used a lazy `^(.+?),` for the
//   city. Against the NEW shape that swallowed the STREET into the city — a real lead landed with
//   city="5734 Woodward Ave, Downers Grove" and an empty address1, which then also tripped the
//   "address incomplete" badge. Split from the RIGHT: the last segment is the state+zip, the one
//   before it is the city, and anything earlier is street. Do not reintroduce a leading lazy match.
// INVARIANT(S): pure, no I/O. Returns nulls for anything it cannot identify with confidence — a
//   segment only counts as the state when it is a REAL US state code, never just "two letters".
//   country_code is 'US' ONLY when a valid US state was actually found; it is never assumed.
function parsePortalAddress(raw) {
  const empty = { address1: null, city: null, state: null, postal_code: null, country_code: null };
  const s = String(raw || '').trim();
  if (!s) return empty;

  const parts = s.split(',').map(p => p.trim()).filter(Boolean);
  if (parts.length < 2) return empty;

  // Last segment: "IL 60516" | "IL 60516-1234" | "IL"
  const tail = parts[parts.length - 1];
  const m = tail.match(/^([A-Za-z]{2})(?:\s+(\d{5}(?:-\d{4})?))?$/);
  if (!m || !US_STATE_CODES.has(m[1].toUpperCase())) return empty;

  const state = m[1].toUpperCase();
  const postal_code = m[2] || null;
  const city = parts[parts.length - 2] || null;
  const address1 = parts.length > 2 ? parts.slice(0, -2).join(', ') : null;

  return { address1, city, state, postal_code, country_code: 'US' };
}

// WHAT: ingests ONE portal wholesale_leads row into this app's `leads` table, idempotently.
// CHANGE-GUARD: this runs repeatedly (on every /leads view), so it must never overwrite work staff
//   have done. Three cases, deliberately: already-ingested → untouched; an existing lead with the
//   same email → LINKED only (portal id + application payload attached, CRM state left alone,
//   because `status`, `assigned_to`, `next_followup_due` and `rejected_reason` are staff-owned);
//   otherwise → inserted as 'new'. Do NOT add a general "refresh the descriptive fields" branch —
//   that is what would silently revert a staff edit on the next page load.
// INVARIANT(S): `leads.email` is UNIQUE, so a duplicate application (the portal has no unique
//   constraint on email) collapses onto one row here rather than erroring; created_at preserves the
//   applicant's original submission time, not the ingest time.
export function upsertPortalLead(row) {
  const now = Date.now();
  const already = db.prepare('SELECT id FROM leads WHERE portal_lead_id = ?').get(row.id);
  if (already) return { action: 'skipped', id: already.id };

  // Everything the portal collected that has no first-class column here, kept verbatim so the lead
  // detail page can render the full application rather than a lossy subset. Kept even for fields
  // ALSO parsed into columns below (row.address) -- the raw text is the fallback when the parse
  // below can't confidently extract a city/state/zip.
  const applicationJson = JSON.stringify({
    portalLeadId: row.id,
    address: row.address || null,
    products: row.products || null,
    notes: row.notes || null,
    hasTaxExemptDoc: !!row.tax_exempt_doc_path,
    submittedAt: row.submitted_at || null,
  });

  const existing = db.prepare('SELECT id, portal_lead_id FROM leads WHERE email = ?').get(row.email);
  if (existing) {
    // The portal has no UNIQUE constraint on email, so more than one portal row can share an
    // address (see INVARIANT above). Only the first portal row to link wins; once
    // existing.portal_lead_id is set to a DIFFERENT id, every later duplicate must be a pure
    // no-op. Without this guard, every /leads render re-ran this UPDATE for every duplicate
    // row, continuously rewriting portal_lead_id/application_data_json and bumping updated_at
    // -- which both spammed writes and reordered getLeads()'s ORDER BY updated_at DESC list on
    // every page view.
    if (existing.portal_lead_id != null && existing.portal_lead_id !== row.id) {
      // Still allow a narrow FEIN backfill from a later duplicate that has it when the FIRST
      // linked portal row didn't -- COALESCE only ever fills a currently-NULL fein, so this stays
      // a true no-op once backfilled. Deliberately does NOT touch portal_lead_id or updated_at:
      // that's what keeps this a no-op for the render-churn regression the guard above exists to
      // fix.
      db.prepare(`UPDATE leads SET fein = COALESCE(fein, ?) WHERE id = ?`).run(row.fein || null, existing.id);
      return { action: 'duplicate_portal_row', id: existing.id };
    }
    db.prepare(`UPDATE leads SET portal_lead_id = ?, application_data_json = ?,
                  fein = COALESCE(fein, ?), updated_at = ? WHERE id = ?`)
      .run(row.id, applicationJson, row.fein || null, now, existing.id);
    return { action: 'linked', id: existing.id };
  }

  // D1 (HANDOFF-2026-08-11): city/state/postal_code are the LOCATION address, parsed best-effort
  // from the portal's free-text row.address. This is deliberately separate from sales_tax_state
  // below (row.state), which the portal maps to the tax-registration state, not location -- see
  // D2 in the handoff: those can legitimately differ (a business registered for sales tax in a
  // different state than it's located in) and this insert does NOT change that existing mapping.
  const parsedAddr = parsePortalAddress(row.address);

  const info = db.prepare(`
    INSERT INTO leads (email, business_name, contact_name, phone, website,
      sales_tax_state, sales_tax_id, fein, source, source_detail,
      address1, city, state, postal_code, country_code,
      application_data_json, portal_lead_id, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'wholesale_form', 'fuzzywumpets.com/pages/wholesale-1',
      ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?)
  `).run(
    row.email, row.business_name || null, row.contact_name || null,
    row.phone || null, row.website || null,
    // NOTE: sales_tax_state comes from the portal's `state` column, which is the BUSINESS's
    // location, not where a resale certificate is registered. Those are different things — the
    // application does not ask for a tax-registration state at all, so this is frequently empty
    // and should not be presented as if the applicant supplied it. Tracked as discrepancy D2.
    row.state || null, row.tax_id || null, row.fein || null,
    // address1 + country_code added 2026-08-16: the parser previously returned neither, so the
    // street was lost and every ingested lead showed "address incomplete" forever.
    parsedAddr.address1, parsedAddr.city, parsedAddr.state, parsedAddr.postal_code, parsedAddr.country_code,
    applicationJson, row.id,
    row.submitted_at || now, now
  );
  return { action: 'inserted', id: info.lastInsertRowid };
}

// WHAT: SQL expression that strips the punctuation humans put in phone numbers, so a stored value
//   can be compared against a digits-only search term.
// WHY: phones are NOT stored in one shape. server.mjs normalizePhone() writes E.164 ('+18282160282')
//   for NANP numbers, but it is only applied by POST /leads/new and /leads/:id/edit — rows created
//   before it existed (lead #3 is plain '8282160282') and rows ingested from the portal by
//   upsertPortalLead() keep whatever the applicant typed, e.g. '(828) 216-0282'. Matching the raw
//   column would find some of those and miss others, which is worse than not searching at all.
// INVARIANT(S): strips + - ( ) space and . only — it never strips digits, so it cannot make two
//   different numbers collide.
const PHONE_DIGITS_SQL =
  "REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(IFNULL(phone,''),'+',''),'-',''),'(',''),')',''),' ',''),'.','')";

// WHAT: single source of the leads WHERE clause + bound params, shared by getLeads and countLeads.
// CHANGE-GUARD: both callers MUST use this. If the filter logic is ever duplicated instead, the
//   count and the rows silently answer different questions and the "showing the first N" banner
//   starts lying — which is the exact defect class this whole change exists to remove.
// INVARIANT(S): every user-controlled value is bound with ?, never interpolated. The phone clause is
//   added ONLY when the search term carries 3+ digits: a term with no digits would reduce to
//   LIKE '%%', which matches every row that has a phone at all.
function buildLeadsWhere({ status, search }) {
  let where = '1=1';
  const params = [];
  if (status && status !== 'all') { where += ' AND status = ?'; params.push(status); }
  if (search) {
    const like = `%${search}%`;
    const digits = String(search).replace(/\D/g, '');
    if (digits.length >= 3) {
      where += ` AND (email LIKE ? OR business_name LIKE ? OR contact_name LIKE ? OR ${PHONE_DIGITS_SQL} LIKE ?)`;
      params.push(like, like, like, `%${digits}%`);
    } else {
      where += ' AND (email LIKE ? OR business_name LIKE ? OR contact_name LIKE ?)';
      params.push(like, like, like);
    }
  }
  return { where, params };
}

// WHAT: one page of leads, newest activity first.
// CHANGE-GUARD: `limit` defaults to the SHARED LEADS_LIST_LIMIT constant, not a local literal, so
//   the SQL cap and the number the UI prints can never drift apart. The GET /leads route pairs this
//   with countLeads() to decide whether to show the truncation banner — if you change the shape
//   returned here, update that route and test/leads-list.test.mjs together.
// INVARIANT(S): still returns a plain ARRAY (six call sites in test/leads-ingest.test.mjs index it
//   directly) — the truncated flag is deliberately NOT bolted on here; ask countLeads instead.
export function getLeads({ status, search, limit = LEADS_LIST_LIMIT, offset = 0 } = {}) {
  const { where, params } = buildLeadsWhere({ status, search });
  return db.prepare(`SELECT * FROM leads WHERE ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset);
}

// WHAT: total leads matching the SAME filters as getLeads, ignoring limit/offset.
// WHY: the list is capped and has no pagination, so without a true total the page cannot tell the
//   difference between "exactly 100 leads" and "the first 100 of 342" — and it used to render both
//   identically. The status chips already showed unbounded per-status counts, so a chip reading
//   "New (150)" sat directly above a 100-row table with nothing explaining the gap.
// INVARIANT(S): shares buildLeadsWhere with getLeads (see its CHANGE-GUARD) so the count always
//   answers the same question as the rows.
export function countLeads({ status, search } = {}) {
  const { where, params } = buildLeadsWhere({ status, search });
  return db.prepare(`SELECT COUNT(*) AS n FROM leads WHERE ${where}`).get(...params).n;
}

export function getLeadCounts() {
  const rows = db.prepare(`SELECT status, COUNT(*) as n FROM leads GROUP BY status`).all();
  const counts = {};
  for (const r of rows) counts[r.status] = r.n;
  return counts;
}

export function getLead(id) {
  return db.prepare('SELECT * FROM leads WHERE id = ?').get(id) || null;
}

// DEPENDS: /leads/:id/edit and /leads/new (server.mjs) both write through this allow-list -- any
//   column added to the `leads` schema that staff should be able to edit must be added HERE or it
//   silently no-ops (this exact trap is what made sales_tax_id/sales_tax_state/fein unwritable
//   despite existing as columns -- see HANDOFF-2026-08-11 "Verified starting facts" #3).
export function updateLead(id, fields) {
  const allowed = ['email','business_name','contact_name','phone','website','business_type',
    'estimated_monthly_volume_usd','source','source_detail','status','custom_tags',
    'assigned_to','next_followup_due','converted_at','shopify_customer_id','rejected_reason',
    'address1','address2','city','state','postal_code','country_code',
    'sales_tax_id','sales_tax_state','fein'];
  const sets = [];
  const vals = [];
  for (const [k, v] of Object.entries(fields)) {
    if (allowed.includes(k)) { sets.push(`${k} = ?`); vals.push(v); }
  }
  if (!sets.length) return;
  sets.push('updated_at = ?');
  vals.push(Date.now(), id);
  db.prepare(`UPDATE leads SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
}

export function addLeadNote(leadId, authorEmail, body, noteType = 'general') {
  return db.prepare(`INSERT INTO lead_notes (lead_id, author_email, body, note_type, created_at) VALUES (?, ?, ?, ?, ?)`)
    .run(leadId, authorEmail, body, noteType, Date.now()).lastInsertRowid;
}

export function getLeadNotes(leadId) {
  return db.prepare('SELECT * FROM lead_notes WHERE lead_id = ? ORDER BY created_at ASC').all(leadId);
}

export function addLeadStatusHistory(leadId, fromStatus, toStatus, note, changedBy) {
  db.prepare(`INSERT INTO lead_status_history (lead_id, from_status, to_status, note, changed_by, changed_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(leadId, fromStatus || null, toStatus, note || null, changedBy || null, Date.now());
}

export function getLeadStatusHistory(leadId) {
  return db.prepare('SELECT * FROM lead_status_history WHERE lead_id = ? ORDER BY changed_at ASC').all(leadId);
}

// ── Backorders ────────────────────────────────────────────────────────────────

// WHAT: LEGACY flag-only writer — records "this line is backordered" locally and touches nothing else.
// CHANGE-GUARD: POST /orders/:id/backorder no longer calls this (it removes the units from Shopify and
//   goes through claimBackorderRemoval). It stays exported because a rollback to the old route code
//   still uses this exact signature, and the DB unit test uses it to seed old-style rows.
// INVARIANT(S): never overwrites a row that already represents units REMOVED from Shopify
//   (shopify_removed_qty > 0) or an in-flight write — the WHERE on the conflict branch makes a legacy
//   re-flag a silent no-op there, because flipping such a row's quantity/status without Shopify would
//   desynchronise the invoice from the order.
export function upsertBackorder(orderId, lineItemId, lineItemTitle, quantity, etaDate, createdBy) {
  db.prepare(`
    INSERT INTO backorders (order_id, line_item_id, line_item_title, quantity, eta_date, status, created_at, created_by, notified)
    VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, 0)
    ON CONFLICT(order_id, line_item_id) DO UPDATE SET
      eta_date = excluded.eta_date, quantity = excluded.quantity, status = 'pending',
      created_at = excluded.created_at, created_by = excluded.created_by
    WHERE backorders.shopify_removed_qty = 0 AND backorders.status NOT IN ('applying', 'restoring')
  `).run(orderId, lineItemId, lineItemTitle, quantity, etaDate || null, Date.now(), createdBy);
}

export function getBackordersForOrder(orderId) {
  return db.prepare('SELECT * FROM backorders WHERE order_id = ? AND status = ? ORDER BY created_at DESC')
    .all(orderId, 'pending');
}

// CURRENT-TOTALS (2026-08-28): COALESCE(current_total, total_price), not total_price. total_price is FROZEN at the pre-edit amount, so every edited order inflated this widget — #38953 alone by $302 after it was edited down to $4,469.82. COALESCE (not `||`/OR) because a fully-removed order's current total is legitimately 0 and must stay 0; only NULL — an un-resynced or pre-migration row — may fall back to the frozen value.
// HISTORY (2026-08-28): this widget rendered $0 for EVERY customer for as long as the CHANGE-GUARD below had described why — renderCustomerDetail passed the GID. The call site now passes shopifyNumericId(customer.id). Until that was fixed the COALESCE above was inert here: a query returning no rows cannot sum the wrong column either.
// SYNC: lib/order-display-totals.mjs is the JS half of the current-vs-frozen rule; getOrderSpendFromCache below carries the identical COALESCE.
// WHAT: sums each order's CURRENT total for a customer across PENDING/PARTIALLY_PAID/UNPAID, non-cancelled orders (the customer-detail outstanding-balance widget).
// CHANGE-GUARD: customer_shopify_id stores the NUMERIC id. Callers holding a GraphQL customer object must pass shopifyNumericId(customer.id), NOT customer.id — a gid:// value matches no row and the widget silently shows $0 instead of erroring.
// INVARIANT(S): the status list must match the financial_status strings Shopify actually returns; total is ROUND()ed to 2dp; cancelled orders must be excluded.
export function getOutstandingBalanceForCustomer(customerId) {
  const rows = db.prepare(
    'SELECT ROUND(SUM(COALESCE(current_total, total_price)), 2) AS total, COUNT(*) AS count FROM orders_cache WHERE customer_shopify_id = ? AND cancelled_at IS NULL AND financial_status IN (\'PENDING\',\'PARTIALLY_PAID\',\'UNPAID\')'
  ).get(customerId);
  return { total: rows?.total || 0, count: rows?.count || 0 };
}

export function getOpenBackorders() {
  return db.prepare('SELECT * FROM backorders WHERE status = ? ORDER BY created_at ASC')
    .all('pending');
}

// WHAT: clears a LEGACY flag-only backorder when its line ships in full (called by POST /orders/:id/fulfill).
// CHANGE-GUARD: scoped to shopify_removed_qty = 0 AND status = 'pending' on purpose. A row with
//   shopify_removed_qty > 0 describes units that are NOT on the Shopify order any more, so shipping the
//   line's remaining units says nothing about them — flipping it to 'fulfilled' would make
//   getBackorderedLinesForOrder drop units that were never shipped (they would vanish from the invoice
//   and the queue). Those rows only leave 'pending' through restoreBackorder (the Undo route).
//   In-flight 'applying'/'restoring' rows are likewise left alone.
export function fulfillBackorder(orderId, lineItemId) {
  db.prepare("UPDATE backorders SET status = 'fulfilled' WHERE order_id = ? AND line_item_id = ? AND status = 'pending' AND shopify_removed_qty = 0")
    .run(orderId, lineItemId);
}

// ── Backorders that REMOVE units from the Shopify order (2026-10-26 hot-fix) ─────────────────────
// Row lifecycle:   (none) ─claim→ 'applying' ─finalize→ 'pending' ─begin→ 'restoring' ─restore→ 'restored'
//                              └abandon→ (previous row, or none)      └revert→ 'pending'
// 'applying'/'restoring' are TRANSIENT: they exist only while a Shopify edit is in flight (or after a
// process death mid-edit). They are invisible to getOpenBackorders/getBackordersForOrder/
// getBackorderedLinesForOrder, which all read status = 'pending' only, and are listed by
// getTransientBackorders so an interrupted write can be reconciled rather than lost.
// SYNC: the status strings here are mirrored by lib/backorder-edit.mjs (BACKORDER_STATUS) — change both.

// WHAT: the raw backorders row for one order line (any status), or null.
export function getBackorderRow(orderId, lineItemId) {
  return db.prepare('SELECT * FROM backorders WHERE order_id = ? AND line_item_id = ?').get(orderId, lineItemId) || null;
}

// WHAT: rows stuck mid-write ('applying'/'restoring'), oldest first — for startup logging and reconcile.
export function getTransientBackorders() {
  return db.prepare("SELECT * FROM backorders WHERE status IN ('applying', 'restoring') ORDER BY created_at ASC").all();
}

// WHAT: units currently REMOVED from the Shopify order for one order, in the shape the invoice needs.
// Returns [{ lineItemId, variantId, sku, title, variantTitle, quantity, unitPrice (Number), currency,
//   lineTotal (Number, 2dp), createdAt (ms), createdBy }], oldest first. (No ETA: removed by owner decision.)
// CHANGE-GUARD: public contract for the invoice/PDF/order-page renderers (built in parallel with this
//   change). status = 'pending' AND shopify_removed_qty > 0 is the WHOLE definition: legacy flag-only
//   rows (shopify_removed_qty = 0) are deliberately excluded — they never removed anything, so showing
//   them as struck-through invoice lines would invent lines the order never lost. 'restored', 'fulfilled'
//   and the transient statuses are excluded too.
// INVARIANT(S): lineItemId is the id the line had when it was flagged; after a FULL removal that id no
//   longer names a live line (Shopify cannot un-remove it), and Undo re-adds the units under a NEW id.
export function getBackorderedLinesForOrder(orderGid) {
  return selectBackorderedLines(db, orderGid);
}
// The one reader behind the function above, parameterised on the handle so the boot backfill
// (backfillPartialInvoiceBackordered, which runs during module init with the handle it is given) reads the
// backorders table through the SAME definition and row shape instead of a copy that could drift.
// SYNC: backfillPartialInvoiceBackordered stores these rows (via serializeBackorderedLines) into already-issued
//   invoices — a change to this definition or shape changes what gets frozen there.
function selectBackorderedLines(database, orderGid) {
  const rows = database.prepare(`
    SELECT * FROM backorders
    WHERE order_id = ? AND status = 'pending' AND shopify_removed_qty > 0
    ORDER BY created_at ASC, id ASC
  `).all(orderGid);
  return rows.map(r => {
    const unitPrice = Number(r.unit_price);
    const unit = Number.isFinite(unitPrice) ? unitPrice : 0;
    return {
      lineItemId: r.line_item_id,
      variantId: r.variant_id || null,
      sku: r.sku || '',
      title: r.line_item_title || '',
      variantTitle: r.variant_title || '',
      quantity: r.shopify_removed_qty,
      unitPrice: unit,
      currency: r.currency || 'USD',
      lineTotal: Math.round(unit * r.shopify_removed_qty * 100) / 100,
      createdAt: r.created_at,
      createdBy: r.created_by || null,
    };
  });
}

// WHAT: phase 1 of a flag — reserves the (order, line) row as 'applying' BEFORE Shopify is touched, with
// the complete invoice snapshot, so a removal that succeeds on Shopify can never be unrecorded.
// c: { orderId, lineItemId, title, variantId, sku, variantTitle, unitPrice (decimal string), currency,
//      quantity, priorQty, createdBy, now }
// Returns { ok:true, prev } (prev = the row this claim overwrote, or null — hand it back to
// abandonBackorderClaim) or { ok:false, reason:'already_backordered'|'in_progress', row }.
// CHANGE-GUARD: only a 'restored'/'fulfilled' row or a LEGACY flag-only pending row (shopify_removed_qty
//   = 0) may be overwritten. A live removed row (pending, shopify_removed_qty > 0) is REFUSED rather than
//   accumulated: accumulating would need a second "confirmed vs intended" quantity to stay reconcilable
//   after a crash, and the Undo-then-reflag path covers the use case.
// INVARIANT(S): a single SQLite transaction; shopify_removed_qty stays 0 until finalizeBackorderRemoval,
//   so nothing reads the row as "units removed" until Shopify has confirmed it.
//   eta_date is always written NULL (the expected-ship-date feature was removed by owner decision); the
//   column itself stays so the schema is additive-only and an older release's inserts/reads keep working,
//   and a claim over a restored/legacy row clears any ETA it carried.
export function claimBackorderRemoval(c) {
  return db.transaction(() => {
    const prev = getBackorderRow(c.orderId, c.lineItemId);
    if (prev) {
      const reusable = prev.status === 'restored' || prev.status === 'fulfilled'
        || (prev.status === 'pending' && prev.shopify_removed_qty === 0);
      if (!reusable) return { ok: false, reason: prev.status === 'pending' ? 'already_backordered' : 'in_progress', row: prev };
    }
    db.prepare(`
      INSERT INTO backorders (order_id, line_item_id, line_item_title, quantity, eta_date, status, created_at, created_by, notified,
                              variant_id, sku, variant_title, unit_price, currency, shopify_removed_qty, restored_at, claim_prior_qty, taxable)
      VALUES (@orderId, @lineItemId, @title, @quantity, NULL, 'applying', @now, @createdBy, 0,
              @variantId, @sku, @variantTitle, @unitPrice, @currency, 0, NULL, @priorQty, @taxable)
      ON CONFLICT(order_id, line_item_id) DO UPDATE SET
        line_item_title = excluded.line_item_title, quantity = excluded.quantity, eta_date = NULL,
        status = 'applying', created_at = excluded.created_at, created_by = excluded.created_by, notified = 0,
        variant_id = excluded.variant_id, sku = excluded.sku, variant_title = excluded.variant_title,
        unit_price = excluded.unit_price, currency = excluded.currency, shopify_removed_qty = 0,
        restored_at = NULL, claim_prior_qty = excluded.claim_prior_qty, taxable = excluded.taxable
    `).run({
      orderId: c.orderId, lineItemId: c.lineItemId, title: c.title || '', quantity: c.quantity,
      now: c.now ?? Date.now(), createdBy: c.createdBy || null,
      variantId: c.variantId || null, sku: c.sku || null, variantTitle: c.variantTitle || null,
      unitPrice: c.unitPrice, currency: c.currency || 'USD', priorQty: c.priorQty ?? null,
      taxable: c.taxable == null ? null : (c.taxable ? 1 : 0),
    });
    return { ok: true, prev };
  })();
}

// WHAT: phase 2 (success) — Shopify confirmed the removal: 'applying' → 'pending' with the units counted.
// Returns true when a row transitioned.
export function finalizeBackorderRemoval(orderId, lineItemId) {
  return db.prepare(`
    UPDATE backorders SET status = 'pending', shopify_removed_qty = quantity
    WHERE order_id = ? AND line_item_id = ? AND status = 'applying'
  `).run(orderId, lineItemId).changes > 0;
}

// WHAT: phase 2 (definite failure) — Shopify did NOT remove the units: undo the claim so no record claims
// the line is backordered. Puts the overwritten row (`prev`, from claimBackorderRemoval) back verbatim, or
// deletes the row when the claim created it. Only ever touches a row still in 'applying'.
export function abandonBackorderClaim(orderId, lineItemId, prev) {
  return db.transaction(() => {
    if (!prev) {
      return db.prepare("DELETE FROM backorders WHERE order_id = ? AND line_item_id = ? AND status = 'applying'")
        .run(orderId, lineItemId).changes > 0;
    }
    return db.prepare(`
      UPDATE backorders SET line_item_title = @line_item_title, quantity = @quantity, eta_date = @eta_date,
        status = @status, created_at = @created_at, created_by = @created_by, notified = @notified,
        variant_id = @variant_id, sku = @sku, variant_title = @variant_title, unit_price = @unit_price,
        currency = @currency, shopify_removed_qty = @shopify_removed_qty, restored_at = @restored_at,
        claim_prior_qty = @claim_prior_qty, taxable = @taxable
      WHERE order_id = @order_id AND line_item_id = @line_item_id AND status = 'applying'
    `).run(prev).changes > 0;
  })();
}

// WHAT: undo phase 1 — 'pending' (units removed) → 'restoring', recording the matching-line quantity seen
// on Shopify beforehand. Returns false when the row is not a live removed-units row (already restored,
// still applying, or a legacy flag-only row — those never reach Shopify).
export function beginBackorderRestore(orderId, lineItemId, priorQty) {
  return db.prepare(`
    UPDATE backorders SET status = 'restoring', claim_prior_qty = ?
    WHERE order_id = ? AND line_item_id = ? AND status = 'pending' AND shopify_removed_qty > 0
  `).run(priorQty ?? null, orderId, lineItemId).changes > 0;
}

// WHAT: undo phase 2 (definite failure) — Shopify did NOT take the units back: 'restoring' → 'pending'.
export function revertBackorderRestore(orderId, lineItemId) {
  return db.prepare("UPDATE backorders SET status = 'pending' WHERE order_id = ? AND line_item_id = ? AND status = 'restoring'")
    .run(orderId, lineItemId).changes > 0;
}

// WHAT: undo phase 2 (success) — the units are back on the order: row → 'restored' (+ restored_at). The
// restore function the Undo route uses. Also accepts a plain 'pending' row, which is how a LEGACY
// flag-only row is cleared (it has nothing on Shopify to put back). Returns true when a row transitioned.
// INVARIANT(S): shopify_removed_qty is kept as history; every reader that means "currently removed"
//   filters on status = 'pending', never on the quantity alone.
export function restoreBackorder(orderId, lineItemId, now = Date.now()) {
  return db.prepare(`
    UPDATE backorders SET status = 'restored', restored_at = ?
    WHERE order_id = ? AND line_item_id = ? AND status IN ('pending', 'restoring')
  `).run(now, orderId, lineItemId).changes > 0;
}

export function logOrderEdit(orderId, editedBy, staffNote, changesJson) {
  db.prepare('INSERT INTO order_edit_log (order_id, edited_by, staff_note, changes_json, ts) VALUES (?, ?, ?, ?, ?)')
    .run(orderId, editedBy, staffNote || null, JSON.stringify(changesJson), Date.now());
}

// Phase 16H: incremental order-edit action ledger (idempotency + audit).
// getEditAction returns the row for an idem_key (or null). A row with status='committed'
// means the action already ran and MUST NOT be re-staged — replay result_json verbatim.
export function getEditAction(idemKey) {
  if (!idemKey) return null;
  return db.prepare('SELECT * FROM order_edit_action WHERE idem_key = ?').get(idemKey) || null;
}

// putEditAction upserts on idem_key. status: 'committed' | 'failed'. payload/result are
// objects (JSON-serialized here). A failed row may later be overwritten by a retry.
export function putEditAction({ idemKey, orderId, action, payload, result, status, editedBy }) {
  db.prepare(`
    INSERT INTO order_edit_action (idem_key, order_id, action, payload_json, result_json, status, edited_by, ts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(idem_key) DO UPDATE SET
      order_id = excluded.order_id, action = excluded.action, payload_json = excluded.payload_json,
      result_json = excluded.result_json, status = excluded.status, edited_by = excluded.edited_by, ts = excluded.ts
  `).run(
    idemKey, orderId, action,
    payload != null ? JSON.stringify(payload) : null,
    result != null ? JSON.stringify(result) : null,
    status, editedBy || null, Date.now()
  );
}

// ── Xero accounting ───────────────────────────────────────────────────────────

export function getXeroMap(orderId) {
  return db.prepare('SELECT * FROM xero_invoice_map WHERE order_id = ?').get(orderId) || null;
}

export function setXeroMap(orderId, xeroInvoiceId, xeroContactId, status, errorText = null) {
  db.prepare(`
    INSERT OR REPLACE INTO xero_invoice_map (order_id, xero_invoice_id, xero_contact_id, status, synced_at, error_text)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(orderId, xeroInvoiceId || null, xeroContactId || null, status, Date.now(), errorText);
}

export function addXeroPending(actionType, payload) {
  return db.prepare(`
    INSERT INTO xero_pending_actions (action_type, payload_json, status, retries, created_at)
    VALUES (?, ?, 'pending', 0, ?)
  `).run(actionType, JSON.stringify(payload), Date.now()).lastInsertRowid;
}

export function getXeroPending(status = 'pending') {
  return db.prepare('SELECT * FROM xero_pending_actions WHERE status = ? ORDER BY created_at ASC').all(status);
}

export function markXeroPendingDone(id) {
  db.prepare("UPDATE xero_pending_actions SET status = 'done', last_attempt_at = ? WHERE id = ?").run(Date.now(), id);
}

export function markXeroPendingFailed(id, errorText, retries) {
  db.prepare(`
    UPDATE xero_pending_actions SET status = 'failed', error_text = ?, retries = ?, last_attempt_at = ? WHERE id = ?
  `).run(String(errorText).slice(0, 500), retries, Date.now(), id);
}

export function getXeroPendingCount() {
  return db.prepare("SELECT COUNT(*) as n FROM xero_pending_actions WHERE status = 'pending'").get().n;
}

export function getXeroInvoiceMaps({ limit = 200 } = {}) {
  return db.prepare('SELECT * FROM xero_invoice_map ORDER BY synced_at DESC LIMIT ?').all(limit);
}

// ── Impersonation nonces ────────────────────────────────────────────────────────

export function createImpersonationNonce({ nonce, customerId, customerEmail, customerDisplayName, adminEmail, readOnly, expiresAt }) {
  db.prepare(`
    INSERT INTO impersonation_nonces (nonce, customer_id, customer_email, customer_display_name, admin_email, read_only, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(nonce, customerId, customerEmail || null, customerDisplayName || null, adminEmail, readOnly ? 1 : 0, expiresAt, Date.now());
}

// WHAT: atomically validates-and-burns an impersonation nonce (rejects unknown, already-used, or expired), returning the row exactly once.
// CHANGE-GUARD: the SELECT-then-UPDATE is not wrapped in a transaction — two concurrent portal redemptions could both read used_at:null before either writes; acceptable today (single-use links, low concurrency) but re-test if impersonation volume rises.
// INVARIANT(S): a nonce must be redeemable at most once; expiry (expires_at) and used_at are both hard gates; gcImpersonationNonces prunes rows older than 2h independently.
export function consumeImpersonationNonce(nonce) {
  const row = db.prepare('SELECT * FROM impersonation_nonces WHERE nonce = ?').get(nonce);
  if (!row) return null;
  if (row.used_at) return null;
  if (row.expires_at < Date.now()) return null;
  db.prepare('UPDATE impersonation_nonces SET used_at = ? WHERE nonce = ?').run(Date.now(), nonce);
  return row;
}

export function gcImpersonationNonces() {
  const cutoff = Date.now() - 2 * 60 * 60 * 1000; // 2h
  db.prepare('DELETE FROM impersonation_nonces WHERE created_at < ?').run(cutoff);
}

// ── Partial invoices ────────────────────────────────────────────────────────

export function getNextInvoiceLetter(orderId) {
  const rows = db.prepare('SELECT invoice_letter FROM partial_invoices WHERE order_id = ? ORDER BY created_at ASC').all(orderId);
  const used = new Set(rows.map(r => r.invoice_letter));
  for (let i = 0; i < 26; i++) {
    const letter = String.fromCharCode(65 + i);
    if (!used.has(letter)) return letter;
  }
  return 'Z';
}

// WHAT: stores a lettered-invoice snapshot. backorderedJson is the backordered lines frozen WITH the snapshot
//   (lib/partial-invoice-backorder.mjs serializeBackorderedLines); omit it (undefined) only to write a LEGACY-shaped
//   row (NULL, frozen at the next boot by backfillPartialInvoiceBackordered) — every real issuing path must pass a
//   string, '[]' when nothing was backordered (POST /orders/:id/partial-invoice does: serializeBackorderedLines
//   always returns a string, so a NEW letter is never treated as legacy).
// CHANGE-GUARD: the INSERT names its columns explicitly; keep it that way (an older release's INSERT does too,
//   which is what makes the additive backordered_json column rollback-safe).
export function createPartialInvoice({ orderId, invoiceLetter, invoiceType, total, shipping, tax, lineItemsJson, backorderedJson, createdBy }) {
  return db.prepare(`
    INSERT INTO partial_invoices (order_id, invoice_letter, invoice_type, total, shipping, tax, line_items_json, backordered_json, created_at, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(orderId, invoiceLetter, invoiceType || 'fulfilled_only', total, shipping || 0, tax || 0, lineItemsJson || '[]',
    backorderedJson == null ? null : String(backorderedJson), Date.now(), createdBy).lastInsertRowid;
}

export function getPartialInvoices(orderId) {
  return db.prepare('SELECT * FROM partial_invoices WHERE order_id = ? ORDER BY created_at ASC').all(orderId);
}

// ── Second build (Build D): read-only order-history timeline ───────────────────
// WHAT: assembles a newest-first activity timeline for ONE order by UNIONing three
//   tables: (a) order_edit_log — the canonical committed-edit ledger (every edit path,
//   legacy batch AND Phase-16H incremental, writes here); (b) order_edit_action — the
//   incremental idempotency ledger, used here ONLY as a graceful fallback when
//   order_edit_log has no rows for the order (today every committed action double-writes
//   to BOTH, so unioning it unconditionally would DOUBLE-list every auto-saved edit —
//   see the live DB: order #7025395859691 has the same line/add in both tables 1ms apart);
//   (c) admin_audit_log — NON-edit audit verbs only (mark_paid / record_manual_payment /
//   order_cancel / create_order / partial_invoice_created / xero:* / visible-note-add …).
// CHANGE-GUARD: this is the de-dupe spine. The order-edit audit verbs (order_edit and the
//   order_edit_line_* / order_edit_discount incremental verbs) are EXCLUDED from the
//   admin_audit_log pull because each of those rows duplicates a row already counted from
//   order_edit_log — including them would double/triple-list a single edit. If a new
//   edit-path audit verb is added, add it to EDIT_AUDIT_ACTIONS below or it will surface twice.
// INVARIANT(S): pure reads, no writes. Every table access is wrapped so a missing table
//   (e.g. order_edit_action on an older DB) degrades to []. Returns rows shaped as
//   { kind, actor, ts, ...} sorted by ts DESC. JSON parsing is delegated to the caller's
//   summarizers — this helper only attaches the raw stored strings.
const EDIT_AUDIT_ACTIONS = new Set([
  'order_edit',
  'order_edit_line_add', 'order_edit_line_custom', 'order_edit_line_qty',
  'order_edit_line_price', 'order_edit_line_remove', 'order_edit_discount',
]);

export function getOrderHistory(orderGid) {
  if (!orderGid) return [];
  const events = [];

  // (a) order_edit_log — canonical committed edits (legacy batch + incremental auto-save).
  let editLogRows = [];
  try {
    editLogRows = db.prepare(
      'SELECT order_id, edited_by, staff_note, changes_json, ts FROM order_edit_log WHERE order_id = ? ORDER BY ts DESC'
    ).all(orderGid);
  } catch { editLogRows = []; }
  for (const r of editLogRows) {
    events.push({ kind: 'edit', actor: r.edited_by, ts: r.ts, staffNote: r.staff_note || null, changesJson: r.changes_json || null });
  }

  // (b) order_edit_action — incremental ledger; FALLBACK ONLY when order_edit_log is empty
  //     for this order (avoids double-listing, since committed actions write to both today).
  //     Guarded: a DB without this table (or without these columns) degrades silently to [].
  if (editLogRows.length === 0) {
    try {
      const actionRows = db.prepare(
        "SELECT order_id, action, payload_json, edited_by, ts FROM order_edit_action WHERE order_id = ? AND status = 'committed' ORDER BY ts DESC"
      ).all(orderGid);
      for (const r of actionRows) {
        events.push({ kind: 'edit_action', actor: r.edited_by, ts: r.ts, action: r.action, payloadJson: r.payload_json || null });
      }
    } catch { /* table absent or schema differs — degrade gracefully */ }
  }

  // (c) admin_audit_log — NON-edit verbs only (edits are covered by (a)/(b) above).
  let auditRows = [];
  try {
    auditRows = db.prepare(
      'SELECT email, action, before_val, after_val, ts FROM admin_audit_log WHERE target = ? ORDER BY ts DESC'
    ).all(orderGid);
  } catch { auditRows = []; }
  for (const r of auditRows) {
    if (EDIT_AUDIT_ACTIONS.has(r.action)) continue; // de-dupe: already counted as an edit
    events.push({ kind: 'audit', actor: r.email, ts: r.ts, action: r.action, beforeJson: r.before_val || null, afterJson: r.after_val || null });
  }

  events.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  return events;
}

// ── Phase 24: Cache helpers ────────────────────────────────────────────────────

// WHAT: coerce a caller-supplied list limit to a sane positive integer, falling back to the default.
// INVARIANT(S): never returns 0/NaN/negative (that would make LIMIT limit+1 return a single row and
// report every list as truncated); hard ceiling keeps a hostile ?limit= from scanning the cache.
const LIST_LIMIT_MAX = 5000;
function normalizeListLimit(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(Math.floor(n), LIST_LIMIT_MAX);
}

// WHAT: attach the truncation signal to a returned row array without changing its shape.
// DEPENDS: server.mjs getOrdersData/getCustomersData read `.truncated` off these arrays to decide
// whether the list page prints "showing the first N" plus a warning banner.
// INVARIANT(S): non-enumerable on purpose — map/filter/JSON.stringify consumers stay unaffected.
function withTruncatedFlag(rows, truncated) {
  Object.defineProperty(rows, 'truncated', { value: !!truncated, enumerable: false });
  return rows;
}

export function upsertCustomerCache(c) {
  const tags = Array.isArray(c.tags) ? c.tags.join(',') : (c.tags || '');
  db.prepare(`
    INSERT OR REPLACE INTO customers_cache
    (shopify_id, gid, email, first_name, last_name, display_name, company, tags, is_b2b,
     amount_spent_total, orders_count, first_order_at, last_order_at, default_address_json,
     created_at, updated_at, synced_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    c.shopify_id, c.gid, c.email || null, c.first_name || null, c.last_name || null,
    c.display_name || null, c.company || null, tags,
    tags.split(',').includes('b2b') ? 1 : 0,
    c.amount_spent_total || 0, c.orders_count || 0,
    c.first_order_at || null, c.last_order_at || null,
    c.default_address_json ? JSON.stringify(c.default_address_json) : null,
    c.created_at || null, c.updated_at || null, Date.now()
  );
}

export function getCustomerFromCache(shopifyId) {
  return db.prepare('SELECT * FROM customers_cache WHERE shopify_id = ?').get(shopifyId) || null;
}

// WHAT: cache-backed customer list feeding /customers (and the dashboard Xero review queue).
// CHANGE-GUARD: the page size now comes from filters.limit (default CUSTOMERS_LIST_LIMIT) and the
// query fetches limit+1 so the caller can tell "exactly a full page" from "there is more". The
// returned array carries a non-enumerable `truncated` boolean — server.mjs reads it to render the
// "showing the first N" footer instead of printing the row count as a complete total.
// NOTE: filters.limit used to be accepted-and-ignored (getCustomersPendingXeroReview passes 999),
// so that caller silently saw only 100 B2B customers; it now gets what it asked for.
// INVARIANT(S): return value is still a plain Array of the same row shape — `truncated` is extra,
// non-enumerable, and invisible to JSON.stringify/map/filter consumers.
export function listCustomersFromCache(filters = {}) {
  const where = [];
  const params = [];
  if (filters.segment === 'b2b') where.push('is_b2b = 1');
  else if (filters.segment === 'has_orders') where.push('orders_count > 0');
  else if (filters.segment === 'no_orders') where.push('orders_count = 0');
  if (filters.q) {
    // DEPENDS: the row mapping below shows `company` as the displayName, so search must match it
    // too — otherwise a customer listed as "Champ Dog" is unfindable by the name on screen.
    where.push("(LOWER(display_name) LIKE ? OR LOWER(email) LIKE ? OR LOWER(COALESCE(company,'')) LIKE ?)");
    const q = '%' + filters.q.toLowerCase() + '%';
    params.push(q, q, q);
  }
  if (filters.tag) {
    where.push('tags LIKE ?');
    params.push('%' + filters.tag + '%');
  }
  let orderBy = 'amount_spent_total DESC';
  if (filters.sort === 'name_asc') orderBy = 'display_name ASC';
  else if (filters.sort === 'orders_desc') orderBy = 'orders_count DESC';
  const limit = normalizeListLimit(filters.limit, CUSTOMERS_LIST_LIMIT);
  // fetch limit+1: the extra row is never returned, it only proves more rows exist
  const sql = `SELECT * FROM customers_cache ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${orderBy} LIMIT ${limit + 1}`;
  const all = db.prepare(sql).all(...params);
  const truncated = all.length > limit;
  const rows = truncated ? all.slice(0, limit) : all;
  // Map to the shape getCustomersData returns (matching live Shopify GraphQL response)
  return withTruncatedFlag(rows.map(r => ({
    id: r.gid,
    displayName: (r.company && r.company.trim()) ? r.company.trim() : r.display_name,
    personalName: r.display_name,
    company: r.company,
    email: r.email,
    phone: null,
    tags: (r.tags || '').split(',').filter(Boolean),
    numberOfOrders: r.orders_count || 0,
    amountSpent: { amount: String(r.amount_spent_total || 0), currencyCode: 'USD' },
    defaultAddress: r.default_address_json ? JSON.parse(r.default_address_json) : null,
    metafields: { edges: [] },
    _fromCache: true,
    _syncedAt: r.synced_at,
  })), truncated);
}

// DEPENDS: Portal and Admin order creation add b2b-portal / b2b-manual-order, and the legacy
// backfill searches tag:b2b. A tag applies only to that order, never to another order by the buyer.
// Use this same exact-token check in SQLite (before LIMIT) and on the live Shopify fallback.
const b2bOrderTags = new Set(['b2b-portal', 'b2b-manual-order', 'b2b']);
export function hasB2BOrderTag(tags) {
  return tags.some(tag => b2bOrderTags.has(tag.trim().toLowerCase()));
}
db.function('has_b2b_order_tag', { deterministic: true }, tags =>
  tags && hasB2BOrderTag(tags.split(',')) ? 1 : 0);

// WHAT: B2B-only order list with q/status/date filters for GET /orders.
// CHANGE-GUARD: there is still no offset/cursor on the cache path — the page size is ORDERS_LIST_LIMIT
// (overridable via filters.limit) and the query fetches limit+1 so overflow is DETECTED: the returned
// array carries a non-enumerable `truncated` flag that server.mjs turns into a "showing the first N"
// footer + warning banner. Dropped rows are now visible to the user, not silent; re-test filter SQL
// after any status-enum change.
// SYNC: getOrdersData in server.mjs checks the same three B2B signals. Customer sync can lag an
// order or demote its buyer. Only the exact order GID links to the Admin Helcim invoice ledger.
export function listOrdersFromCache(filters = {}) {
  const where = [`(c.is_b2b = 1 OR has_b2b_order_tag(o.tags)
                  OR o.gid IN (SELECT order_id FROM helcim_invoice_map))`];
  const params = [];
  if (filters.customer) {
    where.push('o.customer_shopify_id = ?');
    params.push(filters.customer);
  }
  if (filters.q) {
    where.push("(o.name LIKE ? OR LOWER(c.display_name) LIKE ? OR LOWER(c.email) LIKE ? OR LOWER(o.customer_email) LIKE ? OR LOWER(COALESCE(c.company,'')) LIKE ?)");
    const q = '%' + filters.q.toLowerCase() + '%';
    params.push('%' + filters.q + '%', q, q, q, q);
  }
  if (filters.status === 'open') {
    where.push("(o.financial_status IN ('PENDING','AUTHORIZED','PARTIALLY_PAID','UNPAID') OR o.financial_status IS NULL)");
  } else if (filters.status === 'pending') {
    where.push("o.financial_status IN ('PENDING','AUTHORIZED')");
  } else if (filters.status === 'paid') {
    where.push("o.financial_status = 'PAID'");
  } else if (filters.status === 'refunded') {
    where.push("o.financial_status IN ('REFUNDED','PARTIALLY_REFUNDED')");
  } else if (filters.status === 'voided') {
    where.push("o.financial_status = 'VOIDED'");
  }
  if (filters.date) {
    const days = { '7d': 7, '30d': 30, '90d': 90 }[filters.date];
    if (days) {
      const cutoff = Date.now() - days * 86400000;
      where.push('o.created_at >= ?');
      params.push(cutoff);
    }
  }
  const limit = normalizeListLimit(filters.limit, ORDERS_LIST_LIMIT);
  // fetch limit+1: the extra row is never returned, it only proves more rows exist
  const sql = `SELECT o.*, c.display_name AS customer_display_name, c.email AS customer_email_cached, c.company AS customer_company
               FROM orders_cache o
               LEFT JOIN customers_cache c ON o.customer_shopify_id = c.shopify_id
               WHERE ${where.join(' AND ')}
               ORDER BY o.created_at DESC LIMIT ${limit + 1}`;
  const all = db.prepare(sql).all(...params);
  const truncated = all.length > limit;
  const rows = truncated ? all.slice(0, limit) : all;
  return withTruncatedFlag(rows.map(r => ({
    id: r.gid,
    name: r.name,
    processedAt: new Date(r.processed_at || r.created_at).toISOString(),
    createdAt: new Date(r.created_at).toISOString(),
    email: r.customer_email,
    customer: r.customer_shopify_id ? {
      id: 'gid://shopify/Customer/' + r.customer_shopify_id,
      displayName: (r.customer_company && r.customer_company.trim()) ? r.customer_company.trim() : r.customer_display_name,
      personalName: r.customer_display_name,
      company: r.customer_company,
      email: r.customer_email_cached || r.customer_email,
    } : null,
    displayFinancialStatus: r.financial_status || r.display_financial_status,
    displayFulfillmentStatus: r.fulfillment_status || r.display_fulfillment_status,
    totalPriceSet: { presentmentMoney: { amount: String(r.total_price || 0), currencyCode: r.currency || 'USD' } },
    // CURRENT-TOTALS (2026-06-29): frozen total_price stays in totalPriceSet (ORIGINAL); current_total carries
    // the post-edit truth. null column => omit the set entirely so renderOrdersList falls back to frozen.
    currentTotalPriceSet: r.current_total != null
      ? { presentmentMoney: { amount: String(r.current_total), currencyCode: r.currency || 'USD' } } : null,
    currentSubtotalPriceSet: r.current_subtotal != null
      ? { presentmentMoney: { amount: String(r.current_subtotal), currencyCode: r.currency || 'USD' } } : null,
    sourceName: r.source_name,
    note: r.note,
    tags: (r.tags || '').split(',').filter(Boolean),
    lineItems: { edges: [] },
    _fromCache: true,
  })), truncated);
}

export function getOrdersCacheStats() {
  return db.prepare('SELECT COUNT(*) AS total, MAX(synced_at) AS latest FROM orders_cache').get();
}

// WHAT: a stable, deterministic page of cached order ids (ORDER BY shopify_id, not synced_at/created_at
// — those change as rows are touched, which would skip or repeat ids as a caller pages through with a
// rotating offset). Used by reconcileOrderDeletions to sweep the whole cache a batch at a time without
// a dedicated "last checked" column.
// INVARIANT(S): offset wraps modulo the current total in the caller — this function just slices.
export function getOrderShopifyIdsBatch(offset, limit) {
  return db.prepare('SELECT shopify_id FROM orders_cache ORDER BY shopify_id LIMIT ? OFFSET ?')
    .all(limit, offset).map(r => r.shopify_id);
}

export function getCustomerOrdersFromCache(customerShopifyId, opts = {}) {
  let sql = 'SELECT * FROM orders_cache WHERE customer_shopify_id = ?';
  const params = [customerShopifyId];
  if (opts.from) { sql += ' AND created_at >= ?'; params.push(opts.from); }
  if (opts.to)   { sql += ' AND created_at <= ?'; params.push(opts.to); }
  sql += ' ORDER BY created_at DESC';
  return db.prepare(sql).all(...params);
}

export function getCustomerCacheStats() {
  return db.prepare('SELECT COUNT(*) AS total, MAX(synced_at) AS latest FROM customers_cache').get();
}

export function getCustomersCountInCache() {
  return db.prepare('SELECT COUNT(*) as n FROM customers_cache').get().n;
}

// STATUS-CASE (2026-08-09, fixes H15): financial_status/fulfillment_status are normalized to
// UPPERCASE here, at the single write site, because every reader compares uppercase —
// listOrdersFromCache's status buckets (~line 968) and getOutstandingBalanceForCustomer's
// PENDING/PARTIALLY_PAID/UNPAID sum (~line 686). The GraphQL sync paths feed displayFinancialStatus
// (already uppercase, so this is a no-op for them), but the REST orders/* webhook payload is
// LOWERCASE ('paid'), so a webhook-updated order used to drop out of every status-filtered view and
// out of the customer unpaid-balance total until the next full sync overwrote it.
// DEPENDS: readers that lowercase for display (order badge class in server.mjs) normalize on read
// and are unaffected. Do not remove without giving the readers case-insensitive comparisons.
//
// STALE-GUARD (2026-12-04): a payload whose Shopify updated_at is OLDER than the cached row's is
// ignored. Before this the write was a blind INSERT OR REPLACE, so on 2026-12-04 Shopify's late
// webhook retries after the VPS outage overwrote 2 newer cached rows with older payloads. The
// compare-and-write is ONE statement (ON CONFLICT ... DO UPDATE ... WHERE), so the check is made
// against the row as it is at write time, not as it was when the payload was read (a poller page
// fetched before a webhook landed cannot clobber it either).
// INVARIANT(S): equal updated_at WRITES (same Shopify version; a re-sync may carry fields the other
// writer lacks). A null updated_at on either side WRITES (freshness unknown; Shopify always sends it,
// so this is only hand-made/test rows) — the pre-guard behaviour. The DO UPDATE list must name EVERY
// column the INSERT names, or a stale-free update would keep old values REPLACE used to reset.
// Returns true when the row was inserted/updated, false when the payload was stale and skipped.
// DEPENDS: upsertOrderAndLineItemsCache (below) skips the line items when this returns false; the
// webhook (server.mjs) and both backfill scripts write orders through it.
export function upsertOrderCache(o) {
  const info = db.prepare(`
    INSERT INTO orders_cache
    (shopify_id, gid, name, customer_shopify_id, created_at, updated_at, processed_at,
     cancelled_at, closed_at, financial_status, fulfillment_status, display_financial_status,
     display_fulfillment_status, total_price, subtotal_price, total_tax, total_shipping,
     total_discounts, total_refunded, currency, tags, source_name, channel_name, note,
     shipping_address_json, billing_address_json, customer_email, customer_phone,
     fulfillments_json, refunds_json, metafields_json, current_total, current_subtotal, synced_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(shopify_id) DO UPDATE SET
      gid = excluded.gid, name = excluded.name, customer_shopify_id = excluded.customer_shopify_id,
      created_at = excluded.created_at, updated_at = excluded.updated_at,
      processed_at = excluded.processed_at, cancelled_at = excluded.cancelled_at,
      closed_at = excluded.closed_at, financial_status = excluded.financial_status,
      fulfillment_status = excluded.fulfillment_status,
      display_financial_status = excluded.display_financial_status,
      display_fulfillment_status = excluded.display_fulfillment_status,
      total_price = excluded.total_price, subtotal_price = excluded.subtotal_price,
      total_tax = excluded.total_tax, total_shipping = excluded.total_shipping,
      total_discounts = excluded.total_discounts, total_refunded = excluded.total_refunded,
      currency = excluded.currency, tags = excluded.tags, source_name = excluded.source_name,
      channel_name = excluded.channel_name, note = excluded.note,
      shipping_address_json = excluded.shipping_address_json,
      billing_address_json = excluded.billing_address_json,
      customer_email = excluded.customer_email, customer_phone = excluded.customer_phone,
      fulfillments_json = excluded.fulfillments_json, refunds_json = excluded.refunds_json,
      metafields_json = excluded.metafields_json, current_total = excluded.current_total,
      current_subtotal = excluded.current_subtotal, synced_at = excluded.synced_at
    WHERE excluded.updated_at IS NULL OR orders_cache.updated_at IS NULL
       OR excluded.updated_at >= orders_cache.updated_at
  `).run(
    o.shopify_id, o.gid, o.name || null, o.customer_shopify_id || null,
    o.created_at || null, o.updated_at || null, o.processed_at || null,
    o.cancelled_at || null, o.closed_at || null,
    o.financial_status ? String(o.financial_status).toUpperCase() : null,
    o.fulfillment_status ? String(o.fulfillment_status).toUpperCase() : null,
    o.display_financial_status || null, o.display_fulfillment_status || null,
    o.total_price || 0, o.subtotal_price || 0, o.total_tax || 0, o.total_shipping || 0,
    o.total_discounts || 0, o.total_refunded || 0, o.currency || 'USD',
    Array.isArray(o.tags) ? o.tags.join(',') : (o.tags || ''),
    o.source_name || null, o.channel_name || null, o.note || null,
    o.shipping_address_json ? JSON.stringify(o.shipping_address_json) : null,
    o.billing_address_json ? JSON.stringify(o.billing_address_json) : null,
    o.customer_email || null, o.customer_phone || null,
    o.fulfillments_json ? JSON.stringify(o.fulfillments_json) : null,
    o.refunds_json ? JSON.stringify(o.refunds_json) : null,
    o.metafields_json ? JSON.stringify(o.metafields_json) : null,
    // CURRENT-TOTALS (2026-06-29): post-edit truth from the order query (poller/webhook). null when the
    // caller didn't supply them (older sync paths / backfill) — listOrdersFromCache then falls back to frozen.
    o.current_total != null ? o.current_total : null,
    o.current_subtotal != null ? o.current_subtotal : null,
    Date.now()
  );
  return info.changes > 0;
}

// WHAT: writes one order row and, only if that write was not skipped as stale, its line items — in
// one transaction, so a stale redelivery cannot replace the newer line set while its order row was
// rejected, and a reader never sees a new order row next to old lines.
// INVARIANT(S): lineItems empty/missing => the cached lines are left alone (callers only had lines
// to write when the payload carried them). Returns upsertOrderCache's boolean.
// DEPENDS: server.mjs orders/* webhook, scripts/backfill-shopify.mjs, scripts/backfill-orders-per-customer.mjs.
export function upsertOrderAndLineItemsCache(order, lineItems) {
  return db.transaction(() => {
    const wrote = upsertOrderCache(order);
    if (wrote && lineItems && lineItems.length) upsertOrderLineItemsCache(order.shopify_id, lineItems);
    return wrote;
  })();
}

// WHAT: write-through of ONE field pair — financial_status + display_financial_status — onto an order whose status we
// have just changed in Shopify (staff Mark Paid, POST /orders/bulk). The Orders list is served from orders_cache and
// the Shopify orders/updated webhook only lands 2-3 s after the mutation, while the route redirects at once: without
// this the page that says "marked as paid" paints the same order as PENDING (2026-10-27, #39748).
// CHANGE-GUARD: deliberately NOT upsertOrderCache — that REPLACES the whole row and would blank every column the caller
// does not have. This UPDATEs two columns and leaves synced_at and updated_at alone: synced_at feeds the "Synced just
// now" badge, which must keep meaning "the cache was last refreshed FROM Shopify", and updated_at is Shopify's value.
// INVARIANT(S): the webhook / poller still own the row — they upsert it whole, so anything written here is overwritten by
// Shopify's truth on the next sync (a wrong guess self-heals). An order absent from the cache is a no-op (returns 0): this
// never invents a row. Status is stored UPPERCASE, matching upsertOrderCache and every reader (STATUS-CASE above).
// DEPENDS: server.mjs POST /orders/bulk (the only caller; wrapped in try/catch so a cache hiccup never fails a payment).
export function setOrderFinancialStatusInCache(shopifyId, status) {
  const s = String(status || '').toUpperCase();
  if (!s) return 0;
  return db.prepare('UPDATE orders_cache SET financial_status = ?, display_financial_status = ? WHERE shopify_id = ?')
    .run(s, s, String(shopifyId)).changes;
}

// WHAT: REPLACES the cached line items for an order — deletes every existing row for
// order_shopify_id, then inserts the supplied set, all inside one transaction.
// CHANGE-GUARD (2026-08-09, fixes H14): this used to be a bare INSERT OR REPLACE. The table's only
// unique key is the synthetic autoincrement id, which this function never supplies, so REPLACE could
// never fire — every webhook redelivery / re-sync / backfill re-run APPENDED a second full copy of the
// order's lines, and getReportsDataFromCache (which SUMs li.price*li.quantity) double- and triple-counted
// product revenue. The same absence also orphaned rows when an order was edited down to fewer lines.
// Delete-before-insert fixes both. Do NOT revert to a plain insert without adding a real UNIQUE key —
// and note line_id is nullable, so a UNIQUE(order_shopify_id, line_id) index would not constrain
// NULL-line_id rows (SQLite treats NULLs as distinct).
// DEPENDS: callers must pass the COMPLETE current line set for the order, never a partial batch —
// anything omitted is now deleted rather than left behind. Current callers (server.mjs webhook +
// GraphQL sync, scripts/backfill-orders-per-customer.mjs, scripts/backfill-shopify.mjs) all do.
// INVARIANT(S): is_fww_vendor is derived from vendor === 'Fuzzywumpets' (string-literal coupling shared with the backfill scripts); quantity/price default to 0; taxable normalized to 0/1.
export function upsertOrderLineItemsCache(orderShopifyId, lineItems) {
  const del = db.prepare('DELETE FROM order_line_items_cache WHERE order_shopify_id = ?');
  const stmt = db.prepare(`
    INSERT INTO order_line_items_cache
    (order_shopify_id, line_id, variant_shopify_id, product_shopify_id, sku, title,
     variant_title, quantity, price, total_discount, taxable, vendor, is_fww_vendor, synced_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);
  const now = Date.now();
  const run = db.transaction((rows) => {
    del.run(orderShopifyId);
    for (const li of rows) {
      stmt.run(
        orderShopifyId, li.line_id || null, li.variant_shopify_id || null,
        li.product_shopify_id || null, li.sku || null, li.title || null,
        li.variant_title || null, li.quantity || 0, li.price || 0,
        li.total_discount || 0, li.taxable ? 1 : 0, li.vendor || null,
        li.vendor === 'Fuzzywumpets' ? 1 : 0, now
      );
    }
  });
  run(lineItems || []);
}

// WHAT: evicts one order (and its cached line items) from orders_cache entirely — used when the
// live Shopify order(id:) query cleanly answers "no such order," meaning it was deleted.
// CHANGE-GUARD: this is a hard DELETE, not an upsert with a cancelled/closed flag — the row must
// disappear from /orders and /invoices, not just change status, because Shopify no longer has any
// data to show for it. Only call this on a CONFIRMED-missing order (see server.mjs GET /orders/:id
// and reconcileOrderDeletions) — a transient shopifyFetch error must never reach here.
// INVARIANT(S): scoped to one shopify_id; leaves audit_log, xero_invoice_map, and partial-invoice
// rows untouched — those are historical/accounting records that must survive the Shopify order
// itself being deleted.
export function deleteOrderFromCache(shopifyId) {
  const run = db.transaction((id) => {
    db.prepare('DELETE FROM order_line_items_cache WHERE order_shopify_id = ?').run(id);
    db.prepare('DELETE FROM orders_cache WHERE shopify_id = ?').run(id);
  });
  run(String(shopifyId));
}

export function getOrdersFromCache({ customerId, from, to, limit = 250, offset = 0 } = {}) {
  let where = '1=1';
  const params = [];
  if (customerId) { where += ' AND customer_shopify_id = ?'; params.push(customerId); }
  if (from)       { where += ' AND created_at >= ?'; params.push(new Date(from).getTime()); }
  if (to)         { where += ' AND created_at <= ?'; params.push(new Date(to).getTime()); }
  return db.prepare(`SELECT * FROM orders_cache WHERE ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset);
}

export function getOrderFromCache(shopifyId) {
  return db.prepare('SELECT * FROM orders_cache WHERE shopify_id = ?').get(shopifyId) || null;
}

export function getOrderByName(nameOrNumber) {
  // Accepts '#37055' or '37055'
  const withHash    = nameOrNumber.startsWith('#') ? nameOrNumber : '#' + nameOrNumber;
  const withoutHash = nameOrNumber.startsWith('#') ? nameOrNumber.slice(1) : nameOrNumber;
  return db.prepare('SELECT shopify_id FROM orders_cache WHERE name = ? OR name = ? LIMIT 1').get(withHash, withoutHash) || null;
}

export function getOrderSpendFromCache(customerId, from, to) {
  let where = 'customer_shopify_id = ? AND cancelled_at IS NULL';
  const params = [customerId];
  if (from) { where += ' AND created_at >= ?'; params.push(new Date(from).getTime()); }
  if (to)   { where += ' AND created_at <= ?'; params.push(new Date(to).getTime()); }
  return db.prepare(`
    SELECT COUNT(*) as count, COALESCE(SUM(COALESCE(current_total, total_price)), 0) as total
    FROM orders_cache WHERE ${where}
  `).get(...params) || { count: 0, total: 0 };
}

export function getOrdersCountInCache() {
  return db.prepare('SELECT COUNT(*) as n FROM orders_cache').get().n;
}

export function upsertProductCache(p) {
  db.prepare(`
    INSERT OR REPLACE INTO products_cache
    (shopify_id, gid, handle, title, vendor, product_type, status, tags,
     publications_json, variants_json, images_json, created_at, updated_at, synced_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    p.shopify_id, p.gid, p.handle || null, p.title || null, p.vendor || null,
    p.product_type || null, p.status || 'active',
    Array.isArray(p.tags) ? p.tags.join(',') : (p.tags || ''),
    p.publications_json ? JSON.stringify(p.publications_json) : null,
    p.variants_json ? JSON.stringify(p.variants_json) : null,
    p.images_json ? JSON.stringify(p.images_json) : null,
    p.created_at || null, p.updated_at || null, Date.now()
  );
}

export function getProductsCountInCache() {
  return db.prepare('SELECT COUNT(*) as n FROM products_cache').get().n;
}

export function getSyncState(resource) {
  return db.prepare('SELECT * FROM sync_state WHERE resource = ?').get(resource) || null;
}

// WHAT: upserts per-resource sync bookkeeping (last_synced_at, cursor, total, last_error) used by the poller and the backfill scripts to resume.
// CHANGE-GUARD: last_cursor and total_synced use COALESCE(excluded,...) so passing them as null PRESERVES the prior value — callers clearing a cursor must pass an explicit sentinel, not null; re-test resume-after-full-sync logic in backfill-shopify.mjs.
// INVARIANT(S): last_error_at only advances when last_error is non-null; lastSyncedAt defaults to now(); the 'orders_recent' resource row is owned by the live poller, distinct from the backfill 'orders' row.
export function setSyncState(resource, { lastSyncedAt, lastCursor, totalSynced, lastError } = {}) {
  const now = Date.now();
  db.prepare(`
    INSERT INTO sync_state (resource, last_synced_at, last_cursor, total_synced, last_error, last_error_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(resource) DO UPDATE SET
      last_synced_at = excluded.last_synced_at,
      last_cursor = COALESCE(excluded.last_cursor, last_cursor),
      total_synced = COALESCE(excluded.total_synced, total_synced),
      last_error = excluded.last_error,
      last_error_at = CASE WHEN excluded.last_error IS NOT NULL THEN ? ELSE last_error_at END
  `).run(
    resource, lastSyncedAt || now, lastCursor || null, totalSynced || null,
    lastError || null, now, now
  );
}

export function getAllInvoicesForList({ limit = 200, offset = 0 } = {}) {
  return db.prepare(`
    SELECT o.shopify_id, o.name, o.customer_shopify_id, o.customer_email,
           o.created_at, o.total_price, o.financial_status, o.display_financial_status,
           o.tags, 'shopify' as invoice_type, null as invoice_letter,
           c.display_name as customer_name
    FROM orders_cache o
    LEFT JOIN customers_cache c ON o.customer_shopify_id = c.shopify_id
    ORDER BY o.created_at DESC LIMIT ? OFFSET ?
  `).all(limit, offset);
}

export function getPartialInvoicesAll({ limit = 200, offset = 0 } = {}) {
  return db.prepare(`
    SELECT pi.*, o.name as order_name, o.customer_email, c.display_name as customer_name
    FROM partial_invoices pi
    LEFT JOIN orders_cache o ON pi.order_id = ('gid://shopify/Order/' || o.shopify_id)
    LEFT JOIN customers_cache c ON o.customer_shopify_id = c.shopify_id
    ORDER BY pi.created_at DESC LIMIT ? OFFSET ?
  `).all(limit, offset);
}

// WHAT: SQL-side 12-month B2B revenue rollup — monthly series, top-20 customers, top-50 products, and headline totals — all scoped to is_b2b=1 and cancelled_at IS NULL.
// CHANGE-GUARD: product aggregation groups by COALESCE(sku,title) and depends on the line-items cache being free of stale rows (see upsertOrderLineItemsCache guard); re-verify totals against Shopify after schema or vendor-tagging changes.
// INVARIANT(S): the month grid is pre-seeded for all 12 months so gaps render as zero; revenue uses total_price (order-level) for customers/totals but price*quantity (line-level) for products — these two bases can legitimately differ.
export function getReportsDataFromCache() {
  // Phase 24F: SQL-side aggregation of last 12 months
  const now = new Date();
  const cutoff = new Date(now); cutoff.setMonth(now.getMonth() - 11); cutoff.setDate(1); cutoff.setHours(0,0,0,0);
  const cutoffMs = cutoff.getTime();

  const monthRows = db.prepare(`
    SELECT strftime('%Y-%m', datetime(o.created_at/1000, 'unixepoch')) AS month,
           ROUND(SUM(o.total_price), 2) AS revenue,
           COUNT(*) AS orders
    FROM orders_cache o JOIN customers_cache c ON o.customer_shopify_id = c.shopify_id
    WHERE c.is_b2b = 1 AND o.cancelled_at IS NULL AND o.created_at >= ?
    GROUP BY month ORDER BY month
  `).all(cutoffMs);
  const monthMap = new Map();
  for (let i = 11; i >= 0; i--) {
    const d = new Date(now); d.setDate(1); d.setMonth(d.getMonth() - i);
    const key = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`;
    monthMap.set(key, { month: key, revenue: 0, orders: 0 });
  }
  for (const r of monthRows) {
    if (monthMap.has(r.month)) monthMap.set(r.month, { month: r.month, revenue: r.revenue, orders: r.orders });
  }
  const monthly = [...monthMap.values()];

  const customerRows = db.prepare(`
    SELECT c.shopify_id AS id,
           COALESCE(NULLIF(TRIM(c.company), ''), c.display_name) AS name,
           c.email AS email,
           ROUND(SUM(o.total_price), 2) AS revenue,
           COUNT(o.shopify_id) AS orders,
           ROUND(AVG(o.total_price), 2) AS aov
    FROM customers_cache c LEFT JOIN orders_cache o ON o.customer_shopify_id = c.shopify_id AND o.cancelled_at IS NULL
    WHERE c.is_b2b = 1
    GROUP BY c.shopify_id
    HAVING revenue > 0
    ORDER BY revenue DESC LIMIT 20
  `).all();
  const customers = customerRows.map(r => ({
    id: r.id, name: r.name, email: r.email,
    revenue: r.revenue || 0, orders: r.orders || 0, aov: Math.round(r.aov || 0),
  }));

  // DISCOUNT-AWARE (2026-08-05): revenue MUST subtract li.total_discount. li.price is the line's
  // PRE-discount unit price, so `SUM(price*quantity)` alone over-states every discounted order.
  // It only ever netted out because an order discount used to arrive as its own cached row at a
  // NEGATIVE price; order discounts are now per-line discount allocations, which the webhook caches
  // into total_discount instead. Rows written under the old representation are unaffected (their
  // total_discount is 0, so the subtraction is a no-op) — this stays correct across both.
  // DEPENDS: scripts/backfill-orders-per-customer.mjs and scripts/backfill-shopify.mjs must keep
  // populating total_discount from the per-line discountAllocations, or backfilled history silently
  // reverts to the over-stated figure here.
  const productRows = db.prepare(`
    SELECT li.title AS title, li.sku AS sku,
           ROUND(SUM(li.price * li.quantity - COALESCE(li.total_discount, 0)), 2) AS revenue,
           SUM(li.quantity) AS units
    FROM order_line_items_cache li
    JOIN orders_cache o ON o.shopify_id = li.order_shopify_id
    JOIN customers_cache c ON c.shopify_id = o.customer_shopify_id
    WHERE c.is_b2b = 1 AND o.cancelled_at IS NULL
    GROUP BY COALESCE(li.sku, li.title)
    ORDER BY revenue DESC LIMIT 50
  `).all();
  const products = productRows.map(r => ({
    title: r.title, sku: r.sku || '', revenue: r.revenue || 0, units: r.units || 0,
  }));

  const totalsRow = db.prepare(`
    SELECT ROUND(SUM(o.total_price), 2) AS revenue, COUNT(*) AS orders
    FROM orders_cache o JOIN customers_cache c ON c.shopify_id = o.customer_shopify_id
    WHERE c.is_b2b = 1 AND o.cancelled_at IS NULL AND o.created_at >= ?
  `).get(cutoffMs);

  return {
    monthly, customers, products,
    totalRevenue: totalsRow?.revenue || 0,
    totalOrders:  totalsRow?.orders  || 0,
    aov: totalsRow?.orders ? Math.round(totalsRow.revenue / totalsRow.orders) : 0,
    _fromCache: true,
  };
}

export function getTopCustomersAllTime(limit = 5) {
  // All-time top B2B customers by lifetime spend (from cached customer records,
  // which mirror Shopify customer.amountSpent — so this is true lifetime, not just cached orders).
  return db.prepare(`
    SELECT shopify_id AS id,
           COALESCE(NULLIF(TRIM(company), ''), display_name) AS name,
           email,
           amount_spent_total AS spend,
           orders_count AS orders
    FROM customers_cache
    WHERE is_b2b = 1 AND amount_spent_total > 0
    ORDER BY amount_spent_total DESC
    LIMIT ?
  `).all(limit).map(r => ({
    id: 'gid://shopify/Customer/' + r.id,
    name: r.name, email: r.email,
    spend: r.spend || 0, orders: r.orders || 0,
  }));
}

export function listImpersonationsForCustomer(customerId, limit = 10) {
  return db.prepare(`
    SELECT nonce, customer_id, customer_email, admin_email,
           read_only, expires_at, used_at, created_at
    FROM impersonation_nonces
    WHERE customer_id = ?
    ORDER BY created_at DESC
    LIMIT ?
  `).all(String(customerId), limit).map(r => ({
    nonce:        r.nonce,
    customerId:   r.customer_id,
    customerEmail:r.customer_email,
    adminEmail:   r.admin_email,
    readOnly:     !!r.read_only,
    expiresAt:    r.expires_at,
    usedAt:       r.used_at,
    createdAt:    r.created_at,
  }));
}

export const cardReturns = createReturnStore(db);
