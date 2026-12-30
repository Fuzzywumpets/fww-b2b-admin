import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createReturnFlow } from '../lib/return-flow.mjs';
import { createReturnStore, portalPurchase } from '../lib/return-store.mjs';

const gid = 'gid://shopify/Order/1234';
const ledger = {order_id:gid, paid_state:'paid_synced', helcim_status:'PAID', currency:'USD',
  paid_amount:20, amount:20, invoice_id:'555', invoice_number:'FWW-1234'};
const result = {financialStatus:'REFUNDED', refundId:'gid://shopify/Refund/4567'};
function setup() {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE orders_cache(gid TEXT, financial_status TEXT, display_financial_status TEXT, total_refunded REAL)');
  db.prepare('INSERT INTO orders_cache VALUES (?,?,?,0)').run(gid,'PAID','PAID');
  const store = createReturnStore(db);
  const state = {calls:[], time:100, action:'reverse', sale:'32', allow:true, tx:'987'};
  const deps = {
    store, ledger:()=>ledger, terminal:()=> '12', purchase:()=>state.tx, now:()=>state.time,
    inspectShop: async input => ({...input, orderName:'#1234', parentId:state.sale}),
    inspectCard: async input => {
      if(state.replaceDuringCardRead) state.sale='901';
      return {...input, action:state.action, cardBatchId:'123'};
    },
    executeCard: async (card, opts) => {
      state.calls.push('card');
      assert.equal(store.get(gid).helcim_key, opts.idempotencyKey);
      assert.equal(store.get(gid).phase,'helcim_pending');
      if (state.cardTimeout) throw new Error('timeout');
      if (state.revoke) state.allow=false;
      return {...card, transactionId:'456'};
    },
    syncShop: async input => {
      assert.equal(input.helcimTransactionId,'456');
      assert.equal(input.action,state.action === 'reverse'?'void':'refund');
      if (state.offline) throw new Error('unavailable');
      assert(input.beforeWrite());
      assert(!input.beforeWrite());
      assert.equal(store.get(gid).shopify_key, input.idempotencyKey);
      state.calls.push('shop');
      if (state.shopTimeout) throw new Error('timeout');
      return result;
    },
    verifyShop: async () => {state.calls.push('read');return result;},
  };
  const flow = createReturnFlow(deps);
  const session = {sid:'one',actor:'operator',authorized:()=>state.allow,ipAddress:'127.0.0.1'};
  return {flow, state, db, store, deps, session,
    review:async()=>({...session, ...await flow.preview(gid,session.sid)})};
}

for (const action of ['refund','reverse']) test(action+' double submit takes exactly one claim per destination',async()=>{
  const {flow, state, review, store, db}=setup();
  state.action=action;
  const form=await review();
  const attempts=await Promise.allSettled([flow.submit(gid,form),flow.submit(gid,form)]);
  assert.equal(attempts.filter(x=>x.status==='fulfilled').length,1);
  assert.equal(store.get(gid).phase,'complete');
  assert.equal(db.prepare('SELECT total_refunded FROM orders_cache').get().total_refunded,20);
  await assert.rejects(flow.submit(gid,form));
  assert.deepEqual(state.calls,['card','shop']);
});
test('expiry, other session, lost role, purchase, batch or parent changed while reviewing',async()=>{
  for (const mutate of [(s)=>s.time+=310000,(s,f)=>f.sid='other',s=>s.allow=false,
      s=>s.tx='44',s=>s.action='refund',s=>s.sale='99']) {
    const {state, review, flow, store}=setup();
    const form=await review();
    mutate(state,form);
    await assert.rejects(flow.submit(gid,form));
    assert.equal(store.get(gid),undefined);
    assert.deepEqual(state.calls,[]);
  }
});
test('unknown card outcome survives reopen, never retried or projected',async()=>{
  const {state,review,flow,db,deps}=setup();
  const form=await review();
  state.cardTimeout=true;
  await assert.rejects(flow.submit(gid,form),/timeout/);
  const next=createReturnFlow({...deps,store:createReturnStore(db)});
  await assert.rejects(next.preview(gid,form.sid));
  await assert.rejects(next.reconcile(gid,form.authorized));
  assert.deepEqual(state.calls,['card']);
});
test('failed Shopify read or lost role after card allows only the first Shopify write',async()=>{
  for(const fault of ['offline','revoke']){
    const {state,review,flow,store}=setup();
    const form=await review();
    state[fault]=true;
    await assert.rejects(flow.submit(gid,form));
    assert.equal(store.get(gid).phase,'confirmed');
    state.offline=false;state.allow=true;
    await flow.reconcile(gid,form.authorized);
    assert.deepEqual(state.calls,['card','shop']);
  }
});
test('uncertain Shopify write can only be verified by reading',async()=>{
  const {state,review,flow,store}=setup();
  const form=await review();
  state.shopTimeout=true;
  await assert.rejects(flow.submit(gid,form),/timeout/);
  assert.equal(store.get(gid).phase,'shopify_pending');
  await flow.reconcile(gid,form.authorized);
  assert.deepEqual(state.calls,['card','shop','read']);
});
test('Portal accepts identical resends, rejects mismatches, synthetic IDs and ambiguity',()=>{
  const db=new Database(':memory:');
  db.exec('CREATE TABLE helcim_checkout_links(order_id,transaction_id,amount_cents,currency,invoice_number,status)');
  const add=(id,order=gid)=>db.prepare('INSERT INTO helcim_checkout_links VALUES(?,?,?,?,?,?)')
    .run(order,id,2000,'USD',ledger.invoice_number,'paid');
  for(const [tx,order] of [['123','another'],['invoice:555',gid],[null,gid]]){
    db.exec('DELETE FROM helcim_checkout_links');add(tx,order);
    assert.throws(()=>portalPurchase(db,gid,ledger));
  }
  db.exec('DELETE FROM helcim_checkout_links');add('123');add('123');
  assert.equal(portalPurchase(db,gid,ledger),'123');
  add('124');assert.throws(()=>portalPurchase(db,gid,ledger));
});

test('a Shopify sale replaced during the Helcim check cannot authorize a card write',async()=>{
  const {flow,state,review,store}=setup();
  const form=await review();
  state.replaceDuringCardRead=true;
  await assert.rejects(flow.submit(gid,form));
  assert.equal(store.get(gid),undefined);
  assert.deepEqual(state.calls,[]);
});
test('pending claim is durable on disk and blocks a new connection after reopen',async t=>{
  const fs=await import('node:fs');
  const dir=fs.mkdtempSync((await import('node:os')).tmpdir()+'/return-store-');
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=dir+'/scratch.db';
  let db=new Database(file);
  try {
    db.pragma('journal_mode = WAL');
    const store=createReturnStore(db);
    const plan={shop:{orderGid:gid},card:{invoiceId:'11',transactionId:'22'}};
    assert.equal(db.pragma('synchronous',{simple:true}),2);
    assert.ok(store.claim(plan,'user','hk','sk'));
    db.close();
    db=new Database(file);
    const next=createReturnStore(db);
    assert.equal(next.get(gid).phase,'helcim_pending');
    assert.equal(next.claim(plan,'user','new','new'),false);
  } finally {db.close();}
});
