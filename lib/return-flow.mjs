import { createHash, randomUUID, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

export class ReturnBlocked extends Error {}
function check(test, message) {
  if (!test) throw new ReturnBlocked(message);
}
const stale = 'Payment details changed or the review expired. Reopen the order and review it again.';
const held = 'A return has already started. Check its status on the order. Do not issue another return.';

// DEPENDS: one process-local HMAC binds the exact two-provider snapshot to this authenticated
// session for five minutes. Restarts invalidate previews. No money, action or IDs come from a form.
export function createReturnFlow({ store, ledger, purchase, terminal, inspectShop, inspectCard,
  executeCard, syncShop, verifyShop, now = Date.now }) {
  const key = randomBytes(32);
  const signature = (plan, sid, expires) => createHmac('sha256', key)
    .update(JSON.stringify([plan, sid, expires])).digest('hex');

  function identity(gid) {
    const row = ledger(gid);
    check(row && row.order_id === gid && row.paid_state === 'paid_synced' && row.helcim_status === 'PAID'
      && row.currency === 'USD' && row.amount > 0 && row.paid_amount === row.amount
      && row.invoice_number && row.invoice_id, 'Only fully paid and synchronized Helcim invoices qualify.');
    const amountCents = Math.round(row.amount * 100);
    check(Number.isSafeInteger(amountCents) && amountCents / 100 === row.amount, stale);
    const transactionId = purchase(gid, row);
    return { transactionId, invoiceId: String(row.invoice_id), invoiceNumber: row.invoice_number,
      currency: row.currency, amountCents, terminalId: terminal() };
  }
  function unchanged(gid, original) {
    check(JSON.stringify(identity(gid)) === JSON.stringify(original), stale);
  }
  async function snapshot(gid) {
    check(!store.get(gid), held);
    const input = identity(gid);
    // Check the sale last. The four Helcim reads can span an order edit or cancellation.
    const card = await inspectCard(input);
    const shop = await inspectShop({orderGid: gid, amountCents: input.amountCents, currency: input.currency});
    unchanged(gid, input);
    check(!store.get(gid), held);
    check(shop.orderGid === gid && shop.amountCents === input.amountCents && shop.currency === input.currency
      && ['reverse','refund'].includes(card.action)
      && Object.entries(input).every(([k,v]) => card[k] === v), stale);
    return { card, shop };
  }
  async function preview(gid, sid) {
    const plan = await snapshot(gid);
    const expires = now() + 300000;
    return { plan, expires, proof: signature(plan, sid, expires) };
  }
  async function submit(gid, {sid, actor, expires, proof, ipAddress, authorized}) {
    check(isIP(ipAddress) && !ipAddress.includes('%'), 'Could not verify the request IP. No return submitted.');
    check(Number.isSafeInteger(expires) && expires >= now() && typeof proof === 'string' && /^[0-9a-f]{64}$/.test(proof), stale);
    const plan = await snapshot(gid);
    check(authorized() && expires >= now() && timingSafeEqual(Buffer.from(proof),
      Buffer.from(signature(plan, sid, expires))), stale);
    const hk = randomUUID();
    // Bind the original IP and every provider field without storing a raw IP in the ledger.
    // Never replay a claim, even with the same digest. A new preview cannot unlock it.
    const digest = createHash('sha256').update(JSON.stringify([plan, ipAddress])).digest('hex');
    check(store.claim({...plan, digest}, actor, hk, randomUUID()), held);
    const evidence = await executeCard(plan.card, { idempotencyKey: hk, ipAddress });
    check(evidence.action === plan.card.action && evidence.currency === plan.card.currency
      && evidence.amountCents === plan.card.amountCents && /^[1-9]\d*$/.test(evidence.transactionId)
      && String(evidence.transactionId) !== plan.card.transactionId, held);
    check(store.confirm(gid, hk, String(evidence.transactionId)), held);
    return reconcile(gid, authorized);
  }

  // A Helcim claim is permanent. An operator may finish Shopify only after proven approval.
  // A prior Shopify POST, even after a timeout, can only be checked by reading its receipt.
  async function reconcile(gid, authorized) {
    const row = store.get(gid);
    check(row && row.returned_id && authorized(), held);
    if (row.phase === 'complete') return row;
    const {card, shop} = JSON.parse(row.plan_json);
    const input = { ...shop, action: card.action === 'reverse' ? 'void' : 'refund',
      helcimTransactionId: row.returned_id };
    const result = row.phase === 'shopify_pending'
      ? await verifyShop(input)
      : await syncShop({ ...input, idempotencyKey: row.shopify_key,
          beforeWrite() {
            const original = identity(gid);
            check(authorized() && Object.entries(original).every(([k,v]) => card[k] === v), stale);
            return store.beginSync(gid, row.shopify_key);
          } });
    check(result.financialStatus === 'REFUNDED' && /^gid:\/\/shopify\/Refund\/\d+$/.test(result.refundId), held);
    if (!store.finish(gid, row.shopify_key, result.refundId)) check(store.get(gid)?.phase === 'complete', held);
    return store.get(gid);
  }
  return { preview, submit, reconcile };
}
