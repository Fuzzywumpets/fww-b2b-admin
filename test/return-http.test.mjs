import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

// DEPENDS: the existing paid-sync route tests use #1011 too. Keep this simulated
// return in its own in-memory process with no production tokens or inherited flags.
test('operator review -> confirmation -> receipt through the real Admin controller', async t => {
  const listener=net.createServer().listen(0,'127.0.0.1');
  await once(listener,'listening');
  const {port}=listener.address();
  await new Promise(resolve=>listener.close(resolve));
  const origin='http://127.0.0.1:'+port;
  const child=spawn(process.execPath,['server.mjs'],{env:{PATH:process.env.PATH, HOME:process.env.HOME,
    B2B_ADMIN_MOCK:'1', PORT:String(port), B2B_IMPERSONATION_SECRET:'test-impersonation-secret-mock',
    SHOPIFY_WEBHOOK_SECRET:'test-shopify-webhook-secret'},stdio:['ignore','ignore','inherit']});
  t.after(()=>{if(child.exitCode===null) child.kill()});
  let ready=false;
  for(let i=0;i<70&&!ready;i++) {
    assert.equal(child.exitCode,null);
    try { ready=(await fetch(origin+'/healthz')).ok; }
    catch(e){if(e.cause?.code!=='ECONNREFUSED') throw e;}
    if(!ready) await delay(100);
  }
  assert.ok(ready && child.exitCode===null);
  const base='/orders/1011', path=base+'/card-return';
  async function session(email) {
    const r=await fetch(origin+'/__test__/session?email='+encodeURIComponent(email));
    assert.equal(r.status,200);
    return 'b2b_admin_sid='+(await r.json()).sid;
  }
  const owner=await session('alex@fuzzywumpets.com');
  const other=await session('other@example.org');
  const call=(url,cookie=owner,body,source=origin)=>fetch(origin+url,{
    method:body?'POST':'GET',redirect:'manual',headers:{cookie,origin:source},
    body:body?new URLSearchParams(body):undefined});
  assert.equal((await call(path,'')).status,302);
  assert.equal((await call(path,other)).status,403);
  assert.equal((await call(path)).status,409);
  for(const url of [base+'/send-credit-card-invoice','/__test__/helcim-paid/1011',base+'/sync-helcim-payment']){
    assert.ok([200,302,303].includes((await call(url,owner,{})).status));
    if (url.startsWith('/__test__')) {
      // Portal has been paid but Admin's invoice poll has not run yet.
      assert.equal((await call(base+'/cancel',owner,{})).status,409);
    }
  }
  assert.match(await (await call(base)).text(),/Review void or refund/);
  assert.doesNotMatch(await (await call(base,other)).text(),/Review void or refund/);
  assert.equal((await call(base+'/cancel',owner,{refund:'1'})).status,409);
  const review=await call(path);
  assert.equal(review.status,200);
  assert.match(review.headers.get('content-security-policy'),/object-src 'none'/);
  assert.match(review.headers.get('content-security-policy'),/frame-ancestors 'none'/);
  const html=await review.text();
  assert.match(html,/Void USD .* in Helcim/);
  const hidden=name=>html.match(new RegExp('name="'+name+'" value="([^"]+)"'))[1];
  const form={expires:hidden('expires'),proof:hidden('proof'),confirm:'yes'};
  assert.equal((await call(path,owner,{...form,confirm:'no'})).status,400);
  assert.equal((await call(path,owner,form,'https://foreign.example')).status,403);
  assert.equal((await call(path,other,form)).status,403);
  assert.equal((await call(path,owner,{...form,proof:'0'.repeat(64)})).status,409);
  assert.equal((await call(path,owner,form)).status,303);
  assert.equal((await call(path,owner,form)).status,409);
  const receipt=await (await call(base)).text();
  assert.match(receipt,/confirmed by Helcim and recorded in Shopify/);
  assert.match(receipt,/REFUNDED/);
  assert.doesNotMatch(receipt,/Review void or refund|Use the card return before canceling/);
  assert.doesNotMatch(receipt,/action="\/orders\/1011\/mark-paid"/);
  for(const endpoint of ['/mark-paid','/record-payment','/send-credit-card-invoice']){
    assert.equal((await call(base+endpoint,owner,{paymentMethod:'cash'})).status,409);
  }
  assert.equal((await call('/orders/bulk',owner,{ids:'1011',action:'mark-paid'})).status,409);
  assert.equal((await call(base+'/cancel',owner,{refund:'1'})).status,409);
  assert.equal((await call(base+'/cancel',owner,{})).status,302);
});
