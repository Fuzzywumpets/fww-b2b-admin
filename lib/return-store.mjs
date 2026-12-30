// DEPENDS: db.mjs opens one Admin SQLite connection. This ledger is append-once per order,
// invoice and provider transaction. A missing HTTP response never expires a claim.
export function createReturnStore(db) {
  // DEPENDS: a successful INSERT must reach stable storage before an external POST.
  // This connection uses WAL. NORMAL can lose the last transaction on power failure.
  db.pragma('synchronous = FULL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS helcim_returns (
      order_gid TEXT PRIMARY KEY NOT NULL,
      invoice_id TEXT NOT NULL UNIQUE,
      purchase_id TEXT NOT NULL UNIQUE,
      plan_json TEXT NOT NULL,
      actor TEXT NOT NULL,
      helcim_key TEXT NOT NULL UNIQUE,
      shopify_key TEXT NOT NULL UNIQUE,
      phase TEXT NOT NULL CHECK(phase IN ('helcim_pending','confirmed','shopify_pending','complete')),
      returned_id TEXT UNIQUE,
      refund_gid TEXT UNIQUE,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  const read = db.prepare('SELECT * FROM helcim_returns WHERE order_gid=?');
  const claim = db.prepare(`INSERT INTO helcim_returns
    (order_gid,invoice_id,purchase_id,plan_json,actor,helcim_key,shopify_key,phase,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,'helcim_pending',?,?) ON CONFLICT DO NOTHING`);
  const confirmed = db.prepare(`UPDATE helcim_returns SET phase='confirmed',returned_id=?,updated_at=?
    WHERE order_gid=? AND phase='helcim_pending' AND helcim_key=?`);
  const sending = db.prepare(`UPDATE helcim_returns SET phase='shopify_pending',updated_at=?
    WHERE order_gid=? AND phase='confirmed' AND shopify_key=?`);
  const complete = db.prepare(`UPDATE helcim_returns SET phase='complete',refund_gid=?,updated_at=?
    WHERE order_gid=? AND phase='shopify_pending' AND shopify_key=?`);
  return {
    get: gid => read.get(gid),
    claim(plan, actor, hk, sk) {
      const now = Date.now();
      return claim.run(plan.shop.orderGid, plan.card.invoiceId, plan.card.transactionId,
        JSON.stringify(plan), actor, hk, sk, now, now).changes === 1;
    },
    confirm: (gid, key, id) => confirmed.run(id, Date.now(), gid, key).changes === 1,
    beginSync: (gid, key) => sending.run(Date.now(), gid, key).changes === 1,
    finish: db.transaction((gid, key, refundGid) => {
      if (complete.run(refundGid, Date.now(), gid, key).changes !== 1) return false;
      // DEPENDS: Orders reads both status fields. Only project an independently verified full refund.
      db.prepare(`UPDATE orders_cache SET financial_status='REFUNDED',display_financial_status='REFUNDED',
        total_refunded=? WHERE gid=?`).run(JSON.parse(read.get(gid).plan_json).card.amountCents / 100, gid);
      return true;
    }),
  };
}

// DEPENDS: Portal completeHelcimCheckout marks every active resend paid together.
// Multiple copies may agree; mixed identities or invoice-only confirmations cannot authorize a return.
export function portalPurchase(portal, gid, row) {
  if (!portal) throw new Error('Portal unavailable');
  const links = portal.prepare(`SELECT DISTINCT order_id, transaction_id, amount_cents, currency
    FROM helcim_checkout_links WHERE invoice_number=? AND status='paid'`).all(row.invoice_number);
  const link = links[0];
  if (links.length !== 1 || link.order_id !== gid || !/^[1-9]\d*$/.test(link.transaction_id)
      || link.amount_cents !== Math.round(row.amount * 100) || link.currency !== row.currency) {
    throw new Error('No unique verified Portal purchase');
  }
  return link.transaction_id;
}
