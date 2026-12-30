import test from 'node:test';
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';

// At 5f4cd1e the send route had no cancellation guard after its order read.
// Admin accepted cancellation and delivered payable links in cases 301–304.
// Both operations alone worked. Local claims cannot lock a separate Shopify
// client: detect completed external cancellations on the authoritative read.
// DEPENDS: fake-returns-cancel.mjs holds the Shopify reply on demand. The server
// runs with its real SQLite database and routes but no provider credentials.
test('an order can be canceled or invoiced, never both', {timeout:30000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'b2b-cancel-'));
  const listener = createServer().listen(0,'127.0.0.1');
  await once(listener,'listening');
  const {port} = listener.address();
  await new Promise(resolve => listener.close(resolve));
  const origin = 'http://127.0.0.1:'+port;
  const email = 'tester@example.test';
  const events = [];
  const child = fork(new URL('../server.mjs',import.meta.url), [], {
    execArgv:['--import',new URL('./fixtures/fake-returns-cancel.mjs',import.meta.url).href],
    env:{PATH:process.env.PATH, HOME:process.env.HOME, PORT:String(port), B2B_ADMIN_DATA_DIR:dir,
      B2B_ADMIN_ALLOW_TEST_SESSION:'1', B2B_ADMIN_ALLOWED_EMAILS:email, SHOPIFY_BRIDGE_BEARER:'fixture',
      B2B_PORTAL_INTERNAL_TOKEN:'fixture', HELCIM_API_TOKEN:'fixture', HELCIM_SUBDOMAIN_URL:'https://fuzzywumpets.myhelcim.com'}
  });
  child.on('message', message => events.push(message));
  t.after(async () => {
    if (child.connected) { const done = once(child,'exit'); child.disconnect(); await done; }
    await rm(dir,{recursive:true,force:true});
  });
  for (let i=0;i<100;i++) {
    assert.equal(child.exitCode,null);
    try { if ((await fetch(origin+'/healthz')).ok) break; }
    catch (e) { if (e.cause?.code!=='ECONNREFUSED') throw e; }
    await delay(50);
  }
  const session = await fetch(origin+'/__test__/session?email='+encodeURIComponent(email));
  assert.equal(session.status,200);
  const cookie = session.headers.get('set-cookie').split(';')[0];
  const post = (id, action) => fetch(origin+'/orders/'+id+'/'+action,{
    method:'POST',redirect:'manual',body:'{}',headers:{cookie,origin,'content-type':'application/json'}});
  const invoice = id => post(id,'send-credit-card-invoice');
  const cancel = id => post(id,'cancel');
  async function reached(key) {
    for (let i=0;i<100 && !events.includes(key);i++) await delay(20);
    assert.ok(events.includes(key),'missing barrier '+key);
  }
  const accepted = r => assert.match(r.headers.get('location') || '', /success=order_cancel_queued/);
  await t.test('controls: cancellation alone, invoice delivery alone and cancellation after invoice', async () => {
    accepted(await cancel(310));
    assert.equal((await invoice(311)).status,200);
    await reached('email:311');
    assert.equal((await cancel(311)).status,409);
    assert.ok(!events.includes('cancel:311'));
  });
  await t.test('cancellation awaiting Shopify prevents invoice creation and delivery', async () => {
    const pending = cancel(301);
    await reached('cancel-started');
    const response = await invoice(301);
    child.send('cancel-started');
    accepted(await pending);
    assert.equal(response.status,409);
    assert.ok(!events.includes('email:301'));
  });
  await t.test('invoice read started first but its stale balance arrives after cancellation', async () => {
    const pending = invoice(302);
    await reached('read-started');
    accepted(await cancel(302));
    child.send('read-started');
    assert.equal((await pending).status,409);
  });
  await t.test('accepted asynchronous job holds even while order still reads pending', async () => {
    accepted(await cancel(303));
    assert.equal((await invoice(303)).status,409);
    assert.equal((await cancel(303)).status,409);
    assert.equal(events.filter(e=>e==='cancel:303').length,1);
  });
  await t.test('externally canceled order still reporting a balance', async () => {
    assert.equal((await invoice(304)).status,409);
  });
  for (const id of [305,307]) await t.test('unknown outcome '+id+' blocks replay and collection', async () => {
    const r = await cancel(id);
    assert.doesNotMatch(r.headers.get('location') || '',/success=/);
    assert.equal((await cancel(id)).status,409);
    assert.equal((await invoice(id)).status,409);
  });
  await t.test('invoice creation at Helcim blocks cancellation before any map exists', async () => {
    const pending = invoice(308);
    await reached('creating-invoice');
    const result = await cancel(308);
    child.send('creating-invoice');
    assert.equal((await pending).status,200);
    assert.equal(result.status,409);
    assert.ok(!events.includes('cancel:308'));
  });
  await t.test('explicit rejection with no job permits invoice creation', async () => {
    const r = await cancel(306);
    assert.match(r.headers.get('location'),/error=cancel_failed/);
    assert.equal((await invoice(306)).status,200);
    await reached('email:306');
    assert.deepEqual(events.filter(e=>e.startsWith('email:')),['email:311','email:308','email:306']);
    assert.equal(events.filter(e=>e==='create').length,3);
  });
});
