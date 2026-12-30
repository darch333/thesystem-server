import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { secrets } from 'base44:runtime';
import { billingFor, enforcing, isTester } from '../../shared/billing/state.ts';
import { stripeCall, stripeConfigured } from '../../shared/billing/stripe.ts';
import { isOwnerId } from '../../shared/access/owner.ts';
import { isTesterEmail } from '../../shared/access/testers.ts';

// Member-facing billing: status, start a $10/month checkout, open the card portal.
// Only the app's owner is never billed. Admins, IBs and group owners pay like every other member.
// One person can still be excused with tools/billing-set.mts <email> exempt (their record's exempt flag).
async function exemptFor(_svc: any, user: any) {
  return isOwnerId(user?.id) || isTesterEmail(user?.email);
}

async function record(svc: any, userId: string) {
  const page = await svc.entities.BillingAccount.filter({ user_id: userId }, { limit: 1 }).catch(() => ({ items: [] }));
  return (page?.items ?? page ?? [])[0] || null;
}

export default async function (req: Request) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorised' }, { status: 401 });
    const svc = base44.asServiceRole;
    const body: any = await req.json().catch(() => ({}));
    const action = String(body?.action || 'status');
    const exempt = isTester(user) ? false : await exemptFor(svc, user);

    if (action === 'status') {
      const billing = await billingFor(svc, user, { exempt });
      return Response.json({ billing, ready: stripeConfigured() });
    }

    if (!enforcing(user)) return Response.json({ error: 'Billing is not switched on yet.' }, { status: 409 });
    if (exempt) return Response.json({ error: 'Your account does not need a subscription.' }, { status: 409 });
    if (!stripeConfigured()) return Response.json({ error: 'Billing is not set up yet. Please try again soon.' }, { status: 503 });

    await billingFor(svc, user, { exempt }); // makes sure the record exists
    const rec = await record(svc, user.id);
    // Never the request's own address: behind the proxy that is the server's internal one, which a phone cannot open.
    const host = String(secrets.get('PUBLIC_HOST') || '').trim();
    const base = (String(secrets.get('APP_URL') || secrets.get('PUBLIC_URL') || '') || (host ? `https://${host}` : '') || 'https://thesystemplatform.com').replace(/\/$/, '');

    if (action === 'checkout') {
      let customer = rec?.stripe_customer_id || '';
      if (!customer) {
        const c = await stripeCall('POST', '/customers', { email: user.email, name: user.full_name || undefined, metadata: { user_id: user.id } });
        customer = c.id;
        if (rec) await svc.entities.BillingAccount.update(rec.id, { stripe_customer_id: customer });
      }
      const s = await stripeCall('POST', '/checkout/sessions', {
        mode: 'subscription',
        customer,
        client_reference_id: user.id,
        line_items: [{ price: String(secrets.get('STRIPE_PRICE_ID')), quantity: 1 }],
        subscription_data: { metadata: { user_id: user.id } },
        automatic_tax: { enabled: true },
        customer_update: { address: 'auto', name: 'auto' },
        billing_address_collection: 'required',
        tax_id_collection: { enabled: true },
        allow_promotion_codes: true,
        success_url: `${base}/dashboard?billing=success`,
        cancel_url: `${base}/dashboard?billing=cancelled`,
      });
      return Response.json({ url: s.url });
    }

    if (action === 'portal') {
      if (!rec?.stripe_customer_id) return Response.json({ error: 'No subscription yet.' }, { status: 404 });
      const s = await stripeCall('POST', '/billing_portal/sessions', { customer: rec.stripe_customer_id, return_url: `${base}/dashboard` });
      return Response.json({ url: s.url });
    }

    return Response.json({ error: 'Unknown action' }, { status: 400 });
  } catch (e: any) {
    console.log('[billing] error', e?.message);
    return Response.json({ error: e?.message || 'Billing error' }, { status: e?.status && e.status < 600 ? e.status : 500 });
  }
}
