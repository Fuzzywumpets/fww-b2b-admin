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
    if (query.includes('orderMarkAsPaid(')) {
      const gid = variables.input?.id ?? variables.id;
      const num = gid.split('/').pop();
      process.send('mark:'+num);
      return Response.json({data:{orderMarkAsPaid:{userErrors:[],order:{
        id:gid,name:'#'+num,displayFinancialStatus:'PAID',currentTotalPriceSet:{presentmentMoney:{amount:'10.00',currencyCode:'USD'}}
      }}}});
    }
    if (query.includes('orderCancel(')) {
      process.send('cancel:' + id);
      if (['320','321','323'].includes(id)) await pause('cancelling-'+id);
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
      if (['320','321','322'].includes(id)) await pause('balance-'+id);
      if (id === '302') await pause('read-started');
      return Response.json({data:{order}});
    }
  }
  if (String(url).endsWith('/v2/invoices')) {
    if (body.notes.endsWith('#312')) return Response.json({invoiceId:123,token:'fixture',amount:{toString:'10'}});
    if (body.notes.endsWith('#313')) return new Response('',{status:408});
    if (body.notes.endsWith('#314')) {
      process.send('throttled');
      return new Response('', {status:429});
    }
    if (body.notes.endsWith('#315')) return new Response('',{status:403});
    if (body.notes.endsWith('#316')) return Response.json({invoiceId:124,token:{toString:'x'},amount:10});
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
