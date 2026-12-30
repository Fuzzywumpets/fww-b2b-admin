import assert from 'node:assert/strict';
import test from 'node:test';
import { preflightHelcimReturn as verify, executeHelcimReturn as submit } from '../lib/helcim-return.mjs';

const input = Object.freeze({
  transactionId: '117', invoiceId: '203', invoiceNumber: 'INV-A/1&2',
  amountCents: 1999, currency: 'USD', terminalId: '920',
});
const opts = Object.freeze({
  ipAddress: '192.0.2.1', idempotencyKey: '30c8a094-f9cf-4430-9ed0-19dbe1ea63ca',
});
const blocked = { code: 'HELCIM_PREFLIGHT' };
const unknown = { code: 'HELCIM_UNCONFIRMED', outcomeUnknown: true };
const base = 'https://api.helcim.com/v2';

function fake(closed = true) {
  const calls = [];
  const sale = {
    transactionId: 117, type: 'purchase', status: 'APPROVED', cardBatchId: 500,
    amount: 19.99, currency: 'USD', invoiceNumber: input.invoiceNumber, cardToken: 'private-data',
  };
  const invoice = {
    invoiceId: 203, invoiceNumber: input.invoiceNumber, status: 'PAID', currency: 'USD',
    amount: 19.99, amountPaid: 19.99, amountDue: 0,
  };
  const batch = { id: 500, terminalId: 920, closed };
  const receipt = {
    ...sale, transactionId: 118, cardBatchId: closed ? 501 : 500, type: closed ? 'refund' : 'reverse',
  };
  const data = [invoice, sale, [{ ...sale }], batch, receipt];
  const f = {
    calls, data, invoice, batch, sale, receipt, posts: () => calls.filter(c => c.method === 'POST'),
    deps: { token: 'fixture', fetchImpl: async (url, init) => {
      const n = calls.length;
      calls.push({ url, ...init });
      if (typeof data[n] === 'function') return data[n]();
      return Response.json(data[n]);
    } },
  };
  return f;
}

for (const closed of [false, true]) {
  const action = closed ? 'refund' : 'reverse';
  test(action + ' uses the original verified identity, full amount and one keyed POST', async () => {
    const f = fake(closed);
    const plan = await verify(input, f.deps);
    assert.deepEqual(plan, { ...input, action, cardBatchId: '500' });
    assert.ok(Object.isFrozen(plan));
    assert.deepEqual(f.calls.map(c => c.url), [
      '/invoices/203', '/card-transactions/117', '/card-transactions?invoiceNumber=INV-A%2F1%262&limit=2&page=1',
      '/card-batches/500',
    ].map(path => base + path));
    assert.ok(f.calls.every(c => c.method === 'GET' && c.body === undefined));
    const ipAddress = closed ? '2001:db8::1' : opts.ipAddress;
    const result = await submit(plan, { ...opts, ipAddress });
    assert.deepEqual(result, { transactionId: '118', action, amountCents: 1999, currency: 'USD' });
    assert.equal(f.calls.length, 5);
    const [post] = f.posts();
    assert.equal(post.url, base + '/payment/' + action);
    assert.equal(post.headers['idempotency-key'], opts.idempotencyKey);
    assert.deepEqual(JSON.parse(post.body), closed ? { originalTransactionId: 117, ipAddress, amount: 19.99 }
      : { cardTransactionId: 117, ipAddress });
    assert.ok(f.calls.every(c => c.headers['api-token'] === 'fixture' &&
      c.redirect === 'error' && c.signal instanceof AbortSignal));
    await assert.rejects(submit(plan, opts), blocked);
    assert.equal(f.posts().length, 1);
  });
}

test('invalid inputs cannot affect URLs or cause a provider request', async () => {
  const f = fake();
  for (const change of [
    { transactionId: '017' }, { transactionId: '9007199254740992' }, { invoiceId: '../refund' },
    { invoiceNumber: '' }, { invoiceNumber: 'abc\n' }, { amountCents: 0 }, { amountCents: -1 },
    { amountCents: 1.5 }, { amountCents: '1999' }, { terminalId: null }, { currency: 'EUR' },
  ]) await assert.rejects(verify({ ...input, ...change }, f.deps), blocked);
  await assert.rejects(verify(input, { ...f.deps, token: '' }), blocked);
  assert.equal(f.calls.length, 0);
});

test('invoice, payment, history and terminal must independently identify one paid purchase', async () => {
  for (const [part, changes] of Object.entries({
    invoice: [{ status: 'REFUNDED' }, { invoiceId: null }, { invoiceNumber: 'other' }, { amount: 20 },
      { amountPaid: 19.98 }, { amountPaid: 20 }, { amountDue: null }, { amountDue: 1 }, { currency: 'CAD' }],
    sale: [{ transactionId: 119 }, { invoiceNumber: 'other' }, { type: 'capture' }, { status: 'DECLINED' },
      { amount: '19.99' }, { amount: 19.989 }, { currency: 'CAD' }, { cardBatchId: 0 }, { terminalId: 1 }],
    batch: [{ terminalId: 999 }, { closed: 'false' }, { closed: null }, { id: 501 }],
  })) {
    for (const change of changes) {
      const f = fake();
      Object.assign(f[part], change);
      await assert.rejects(verify(input, f.deps), blocked);
      assert.equal(f.posts().length, 0);
    }
  }
});

test('extra activity, duplicate rows, wrong or incomplete histories are ineligible', async () => {
  const { sale } = fake();
  for (const history of [
    [], null, {}, [null], [sale, sale], [sale, { ...sale, type: 'refund', transactionId: 200 }],
    [sale, { ...sale, type: 'reverse', transactionId: 201 }], [{ ...sale, cardBatchId: 99 }],
    [{ ...sale, invoiceNumber: 'mismatch' }], [{ ...sale, type: 'refund' }], [{ ...sale, amount: 0 }],
  ]) {
    const f = fake();
    f.data[2] = history;
    await assert.rejects(verify(input, f.deps), blocked);
    assert.equal(f.posts().length, 0);
  }
});

test('a changed client, forged plan, bad key or invalid IP cannot submit', async () => {
  const f = fake();
  const plan = await verify(input, f.deps);
  await assert.rejects(submit({ ...plan, action: 'reverse' }, opts), blocked);
  for (const change of [
    { token: 'other' }, { fetchImpl: fake().deps.fetchImpl }, { idempotencyKey: 'x' },
    { ipAddress: 'unknown' }, { ipAddress: '192.0.2.2,192.0.2.3' }, { ipAddress: 'fe80::1%1' },
  ]) await assert.rejects(submit(plan, { ...opts, ...change }), blocked);
  assert.equal(f.posts().length, 0);
});

test('same-plan concurrent submissions send a single request', async () => {
  const f = fake();
  const plan = await verify(input, f.deps);
  const results = await Promise.allSettled([submit(plan, opts), submit(plan, opts)]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].reason.code, blocked.code);
  assert.equal(f.posts().length, 1);
});

test('all ambiguous responses hold for reconciliation, without leaking details or retrying', async () => {
  for (const change of [
    { transactionId: 117 }, { transactionId: null }, { status: 'DECLINED' }, { type: 'purchase' },
    { type: 'refund' }, { amount: 10 }, { amount: -19.99 }, { currency: 'CAD' },
    { cardBatchId: 15 }, { invoiceNumber: 'other' }, { terminalId: 12 },
    { originalTransactionId: 15 }, { errors: ['private-data'] },
  ]) {
    const f = fake(false);
    Object.assign(f.receipt, change);
    const plan = await verify(input, f.deps);
    await assert.rejects(submit(plan, opts), unknown);
    await assert.rejects(submit(plan, opts), blocked);
    assert.equal(f.posts().length, 1);
  }
});

test('timeouts, malformed replies and non-200 statuses fail closed at every stage', async () => {
  for (const fail of [
    () => { throw Error('private-data'); }, () => new Response('private-data'),
    ...[307, 400, 429, 500].map(status => () => Response.json({ error: 'private-data' }, { status })),
  ]) {
    for (let n = 0; n <= 4; n++) {
      const f = fake();
      f.data[n] = fail;
      const action = async () => submit(await verify(input, f.deps), opts);
      await assert.rejects(action(), err => {
        assert.doesNotMatch(err.stack, /private-data/);
        assert.equal(err.code, n === 4 ? unknown.code : blocked.code);
        return true;
      });
      assert.equal(f.calls.length, n + 1);
      assert.equal(f.posts().length, n === 4 ? 1 : 0);
    }
  }
});

for (const change of [{invoiceNumber:undefined}, {cardToken:'another'}]) {
  test('an approved amount without consistent purchase evidence is held: '+Object.keys(change)[0],async()=>{
    const f=fake();
    Object.assign(f.receipt,change);
    await assert.rejects(submit(await verify(input,f.deps),opts),unknown);
    assert.equal(f.posts().length,1);
  });
}
test('a return can cite the purchase directly instead of the invoice',async()=>{
  const f=fake(); delete f.receipt.invoiceNumber;
  f.receipt.originalTransactionId=117;
  assert.equal((await submit(await verify(input,f.deps),opts)).transactionId,'118');
});
