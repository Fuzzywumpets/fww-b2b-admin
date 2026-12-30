import Database from 'better-sqlite3';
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
  let child, cookie;
  async function stop() {
    if (child?.connected) {
      const done = once(child,'exit');
      child.disconnect();
      await done;
    }
  }
  t.after(async () => {
    await stop();
    await rm(dir,{recursive:true,force:true});
  });
  async function start() {
    child = fork(new URL('../server.mjs',import.meta.url), [], {
      execArgv:['--import',new URL('./fixtures/fake-returns-cancel.mjs',import.meta.url).href],
      env:{PATH:process.env.PATH, HOME:process.env.HOME, PORT:String(port), B2B_ADMIN_DATA_DIR:dir,
        B2B_ADMIN_ALLOW_TEST_SESSION:'1', B2B_ADMIN_ALLOWED_EMAILS:email, SHOPIFY_BRIDGE_BEARER:'fixture',
        B2B_PORTAL_INTERNAL_TOKEN:'fixture', HELCIM_API_TOKEN:'fixture', HELCIM_SUBDOMAIN_URL:'https://fuzzywumpets.myhelcim.com'}
    });
    child.on('message', message => events.push(message));
    for (let i=0;i<100;i++) {
      assert.equal(child.exitCode,null);
      try { if ((await fetch(origin+'/healthz')).ok) break; }
      catch (e) { if (e.cause?.code!=='ECONNREFUSED') throw e; }
      await delay(50);
    }
    const session = await fetch(origin+'/__test__/session?email='+encodeURIComponent(email));
    assert.equal(session.status,200);
    cookie = session.headers.get('set-cookie').split(';')[0];
  }
  await start();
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
  // Before the fix, coercion errors on an HTTP 200 and an HTTP 408
  // released the invoice claim. A separate connection must still see it.
  for (const id of [312,313,316]) await t.test('indeterminate created invoice '+id+' retains the on-disk hold', async () => {
    const response = await invoice(id);
    assert.equal(response.status,502);
    const reopened = new Database(join(dir,'admin.db'),{readonly:true});
    try {
      assert.ok(reopened.prepare('SELECT 1 FROM helcim_invoice_claims WHERE order_id=?').get('gid://shopify/Order/'+id));
    } finally { reopened.close(); }
    assert.equal((await cancel(id)).status,409);
    assert.equal((await invoice(id)).status,409);
  });
  await t.test('restart cannot forget accepted cancellations or indeterminate invoice outcomes', async () => {
    await stop();
    await start();
    for (const id of [301,302,303,305,307,312,313,316]) {
      assert.equal((await invoice(id)).status,409);
      assert.equal((await cancel(id)).status,409);
    }
  });
  await t.test('a definite Helcim rejection can release the matching invoice claim', async () => {
    assert.equal((await invoice(315)).status,502);
    accepted(await cancel(315));
  });
  await t.test('releasing an aged claim during a throttle delay prevents a second dispatch', async () => {
    const first = invoice(314);
    await reached('throttled');
    // Model the checked release by another worker without waiting five minutes.
    const other = new Database(join(dir,'admin.db'));
    try {
      assert.equal(other.prepare('DELETE FROM helcim_invoice_claims WHERE order_id=?').run('gid://shopify/Order/314').changes,1);
    } finally { other.close(); }
    accepted(await cancel(314));
    assert.equal((await first).status,502);
    assert.equal(events.filter(e=>e==='throttled').length,1);
  });
  // At d9abb0e all three reads could outlive their initial hold check.
  const mark = (id, action) => fetch(origin+'/orders/'+(action==='bulk'?'bulk':id+'/'+action),{
    method:'POST',redirect:'manual',headers:{cookie,origin,'content-type':'application/json'},
    body:JSON.stringify(action==='bulk'?{ids:['322','323'],action:'mark-paid'}:{paymentMethod:'cash'})});
  for (const [id,action] of [['320','mark-paid'],['321','record-payment'],['323','bulk']]) {
    await t.test('hold starts after balance read begins: '+action, async () => {
      const payment = mark(id,action);
      const key = 'balance-'+(action==='bulk'?'322':id);
      await reached(key);
      const cancellation = cancel(id);
      await reached('cancelling-'+id);
      child.send(key);
      const reply = await payment;
      child.send('cancelling-'+id);
      accepted(await cancellation);
      assert.ok(!events.includes('mark:'+id),'unexpected Shopify payment for '+id);
      assert.ok(reply.status===409 || /error=/.test(reply.headers.get('location')));
      if (action==='bulk') await reached('mark:322');
    });
  }
  for (const action of ['mark-paid','record-payment']) await t.test('ordinary payment: '+action, async () => {
    const id = action==='mark-paid'?'324':'325';
    await mark(id,action);
    await reached('mark:'+id);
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
