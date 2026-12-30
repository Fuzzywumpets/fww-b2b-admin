// DEPENDS: test/returns-cancel.test.mjs drives the actual Admin routes in a throwaway
// process. No request, including unexpected background activity, can leave this fake.
if (!process.send || !process.env.B2B_ADMIN_DATA_DIR || process.env.B2B_ADMIN_MOCK) throw Error('fixture only');
const pending = new Map();
process.on('disconnect', () => process.exit(0));
process.on('message', key => pending.get(key)?.());
async function pause(key) {
  const ready = new Promise(resolve => pending.set(key, resolve));
  process.send(key);
  await ready;
  pending.delete(key);
}
let serial = 100;
globalThis.fetch = async (url, options = {}) => {
  const body = JSON.parse(options.body || '{}');
  if (String(url).endsWith('/api/graphql')) {
    const {query,variables} = body;
    const id = variables?.id?.split('/').pop();
    if (query.includes('orderCancel(')) {
      process.send('cancel:' + id);
      if (id === '301') await pause('cancel-started');
      if (id === '305') throw Error('simulated connection loss');
      const answer = id === '306' ? { job:null, userErrors:[{message:'refused'}] } :
        id === '307' ? null : {job:{id:'gid://shopify/Job/'+id},userErrors:[]};
      return Response.json({data:{orderCancel:answer}});
    }
    if (id && query.includes('totalOutstandingSet')) {
      const money = {presentmentMoney:{amount:'10.00',currencyCode:'USD'}};
      const order = {id:variables.id,name:'#'+id,customer:{email:'buyer@example.test'},
        cancelledAt:id === '304' ? '2026-01-01T00:00:00Z' : null, displayFinancialStatus:'PENDING',
        totalOutstandingSet:money,totalPriceSet:money,currentTotalPriceSet:money,
        lineItems:{edges:[],pageInfo:{hasNextPage:false,endCursor:null}}};
      if (id === '302') await pause('read-started');
      return Response.json({data:{order}});
    }
  }
  if (String(url).endsWith('/v2/invoices')) {
    process.send('create');
    if (body.notes.endsWith('#308')) await pause('creating-invoice');
    const invoiceId = ++serial;
    return Response.json({invoiceId,invoiceNumber:'TEST-'+invoiceId,token:'fixture',amount:10});
  }
  if (String(url).endsWith('/__internal__/visible-note')) {
    process.send('email:'+body.orderId.split('/').pop());
    return Response.json({ok:true,email:{sent:true}});
  }
  throw Error('unhandled fixture request');
};
