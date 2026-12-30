import { createReturnFlow, ReturnBlocked } from './return-flow.mjs';
import { portalPurchase } from './return-store.mjs';
import { preflightHelcimReturn, executeHelcimReturn } from './helcim-return.mjs';
import { preflightShopifyReturn, syncShopifyReturn, verifyShopifyReturn } from './shopify-return.mjs';

// DEPENDS: registration and order-detail rendering in server.mjs share these permissions.
// Explicit individual operators only, in addition to the normal dashboard allowlist.
export function cardOperator(email, mock, testEnv, allowed) {
  if (testEnv || (!mock && process.env.B2B_ADMIN_ALLOW_TEST_SESSION === '1')) return false;
  const address = String(email || '').toLowerCase();
  if (mock) return address === 'alex@fuzzywumpets.com';
  return allowed(address) && /^[^@\s]+@[^@\s]+$/.test(address) &&
    (process.env.B2B_HELCIM_RETURN_OPERATORS || '').split(',').some(e => e.trim().toLowerCase() === address);
}

export function returnPanel(num, ledger, receipt, enabled, paid, h) {
  if (!ledger || !/^[1-9]\d*$/.test(num)) return '';
  const path = '/orders/' + num + '/card-return';
  let text, button = '';
  if (receipt) {
    const {card} = JSON.parse(receipt.plan_json);
    const action = card.action === 'reverse' ? 'Void' : 'Refund';
    const label = action + ' · ' + card.currency + ' ' + (card.amountCents / 100).toFixed(2);
    if (receipt.phase === 'complete') {
      text = label + ' confirmed by Helcim and recorded in Shopify. Helcim transaction ' + receipt.returned_id + '.';
    } else if (receipt.phase === 'helcim_pending') {
      text = label + ' in progress or unconfirmed. Do not retry. Check the original transaction in Helcim.';
    } else {
      const sent = receipt.phase === 'shopify_pending';
      text = label + ' confirmed by Helcim (' + receipt.returned_id + '). ' +
        (sent ? 'Shopify outcome unconfirmed. Check only, do not submit another refund.' : 'Shopify still needs the refund record.');
      if (enabled) button = '<form method="POST" action="'+path+'/sync"><button class="btn btn-secondary">'+
        (sent ? 'Check Shopify record' : 'Finish Shopify sync')+'</button></form>';
    }
  } else if (paid && ledger.paid_state === 'paid_synced') {
    text = 'Return the full card payment through Helcim. This leaves the order and inventory intact.';
    if (enabled) button = '<a class="btn btn-secondary" href="'+path+'">Review void or refund</a>';
    else text = 'Only a designated operator can return this Helcim card payment.';
  } else return '';
  return '<section class="card" style="display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap;padding:14px;margin-bottom:16px"><div style="flex:1;min-width:210px"><strong>Helcim card return</strong><div style="margin-top:5px">'+h(text)+'</div></div>'+button+'</section>';
}

export function installReturns({ app, requireAuth, enabled, current, mock, mockProviders,
  store, ledger, getPortalDb, shopifyFetch, layout, h, audit }) {
  const flow = createReturnFlow({
    store, ledger,
    ...(mock ? mockProviders : {
      purchase: (gid, row) => portalPurchase(getPortalDb(), gid, row),
      terminal: () => process.env.B2B_HELCIM_TERMINAL_ID,
      inspectShop: input => preflightShopifyReturn(shopifyFetch, input),
      inspectCard: preflightHelcimReturn,
      executeCard: executeHelcimReturn,
      syncShop: input => syncShopifyReturn(shopifyFetch, input),
      verifyShop: input => verifyShopifyReturn(shopifyFetch, input),
    })
  });
  const route = '/orders/:id/card-return';
  const handle = mode => async (req, res) => {
    // Keep the site's existing policy as well as disabling framing of financial actions.
    res.set('Cache-Control','no-store');
    res.append('Content-Security-Policy',"frame-ancestors 'none'");
    const {sid,email} = req.adminSession;
    const authorized = () => enabled(email) && current(sid)?.email === email;
    const num = req.params.id;
    if (!authorized() || !/^[1-9]\d{0,19}$/.test(num)) return res.sendStatus(403);
    const gid = 'gid://shopify/Order/' + num;
    const url = '/orders/' + num;
    const page = (title, body) => layout({title, session:req.adminSession, activePath:'/orders',
      content:'<div class="card" style="max-width:620px;margin:32px auto;padding:24px"><h1>'+h(title)+'</h1>'+body+
        '<a class="btn btn-ghost" href="'+url+'">Back to order</a></div>'});
    if (mode !== 'preview') {
      const origin = req.get('origin');
      const origins = mock ? ['http://' + req.get('host')] :
        ['https://b2badmin.fuzzywumpets.com','https://b2badmin.fuzzyreporting.com'];
      if (!origins.includes(origin) || origin !== (mock ? 'http://' : 'https://') + req.get('host') ||
          (req.get('sec-fetch-site') && req.get('sec-fetch-site') !== 'same-origin')) return res.sendStatus(403);
    }
    try {
      if (mode === 'preview') {
        const {plan:{card,shop}, proof, expires} = await flow.preview(gid, sid);
        const verb = card.action === 'reverse' ? 'Void' : 'Refund';
        const total = h(card.currency) + ' ' + (card.amountCents / 100).toFixed(2);
        const title = verb + ' payment for ' + shop.orderName;
        return res.send(page(title, `<p style="font-size:24px;margin:16px 0"><strong>${total}</strong> · original card</p>
          <p style="margin-bottom:12px;overflow-wrap:anywhere">Helcim invoice ${h(card.invoiceNumber)} · purchase ${h(card.transactionId)} · terminal ${h(card.terminalId)}</p>
          <p>${verb === 'Void' ? 'The batch is open. This will void the entire purchase.' : 'The batch is closed. This will refund the entire purchase.'}
          After Helcim confirms, Admin will record the return in Shopify. No cancellation, restock or customer email.</p>
          <form style="margin-top:16px" method="POST" action="${url}/card-return" onsubmit="this.querySelector('button').disabled=true">
            <input type="hidden" name="proof" value="${proof}"><input type="hidden" name="expires" value="${expires}">
            <label style="display:flex;align-items:center;gap:12px;min-height:48px;cursor:pointer"><input style="width:24px;height:24px;flex:none" type="checkbox" name="confirm" value="yes" required> I confirm this full ${verb.toLowerCase()} to the original card.</label>
            <p style="margin:20px 0 24px"><button type="submit" class="btn btn-primary" style="min-height:44px;white-space:normal">${verb} ${total} in Helcim</button></p>
          </form>`));
      }
      if (mode === 'submit') {
        if (req.body?.confirm !== 'yes') return res.sendStatus(400);
        // Admin listens only on loopback behind the Cloudflare tunnel. Never use a form IP.
        await flow.submit(gid, {sid, actor:email, authorized, expires:Number(req.body.expires),
          proof:req.body.proof, ipAddress:mock ? '127.0.0.1' : req.get('cf-connecting-ip') || ''});
      } else {
        await flow.reconcile(gid, authorized);
      }
      audit(email, 'helcim_return_'+mode, gid, null, {phase:store.get(gid).phase});
      return res.redirect(303, url);
    } catch (e) {
      const phase = store.get(gid)?.phase;
      // Provider exceptions may carry card details. Persist only the local phase and operation.
      console.error('Card return held', mode, num, phase || 'preflight', e instanceof ReturnBlocked ? 'guard' : 'dependency');
      if (mode !== 'preview') audit(email, 'helcim_return_held', gid, null, {mode, phase:phase || 'preflight'});
      const reason = phase ? 'A return already exists. Check its status on the order. Do not refund again.' :
        e instanceof ReturnBlocked ? e.message : 'Could not verify the original payment, batch and Shopify balance. No return was sent.';
      return res.status(409).send(page('Card return paused', '<p>'+h(reason)+'</p>'));
    }
  };
  app.get(route, requireAuth, handle('preview'));
  app.post(route, requireAuth, handle('submit'));
  app.post(route+'/sync', requireAuth, handle('sync'));
}
