import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { secrets } from 'base44:runtime';
import { verifyWebhook } from '../../shared/billing/stripe.ts';
import { GRACE_DAYS } from '../../shared/billing/state.ts';

// Stripe -> BillingAccount. Signature checked; events older than the last applied one are ignored.
const DAY = 86_400_000;
const iso = (sec: any) => (Number.isFinite(Number(sec)) && Number(sec) > 0 ? new Date(Number(sec) * 1000).toISOString() : null);

export default async function (req: Request) {
  const raw = await req.text();
  const secret = String(secrets.get('STRIPE_WEBHOOK_SECRET') || '');
  if (!(await verifyWebhook(raw, req.headers.get('stripe-signature'), secret))) {
    return Response.json({ error: 'bad signature' }, { status: 400 });
  }
  try {
    const ev = JSON.parse(raw);
    const obj = ev?.data?.object || {};
    const svc = createClientFromRequest(req).asServiceRole;
    const at = Number(ev.created) * 1000 || Date.now();

    // Which member? metadata first, then client_reference_id, then a lookup by customer id.
    let userId = obj?.metadata?.user_id || obj?.client_reference_id || obj?.subscription_details?.metadata?.user_id || '';
    const customer = typeof obj.customer === 'string' ? obj.customer : '';
    let rec: any = null;
    const find = async (q: any) => { const p = await svc.entities.BillingAccount.filter(q, { limit: 1 }).catch(() => ({ items: [] })); return (p?.items ?? p ?? [])[0] || null; };
    if (userId) rec = await find({ user_id: userId });
    if (!rec && customer) rec = await find({ stripe_customer_id: customer });
    if (!rec && userId) rec = await svc.entities.BillingAccount.create({ user_id: userId, status: 'trialing' });
    if (!rec) { console.log('[stripeWebhook] no member for', ev.type); return Response.json({ ok: true, ignored: true }); }

    const last = Date.parse(rec.last_event_at || '');
    if (Number.isFinite(last) && at < last) return Response.json({ ok: true, stale: true });

    const patch: any = { last_event_at: new Date(at).toISOString() };
    if (customer) patch.stripe_customer_id = customer;

    switch (ev.type) {
      case 'checkout.session.completed':
        if (obj.subscription) patch.stripe_subscription_id = obj.subscription;
        break;
      case 'customer.subscription.created':
      case 'customer.subscription.updated': {
        patch.stripe_subscription_id = obj.id;
        patch.status = obj.status;
        patch.cancel_at_period_end = obj.cancel_at_period_end === true;
        const end = iso(obj.current_period_end ?? obj.items?.data?.[0]?.current_period_end);
        if (['active', 'trialing'].includes(obj.status) && end) { patch.paid_until = end; patch.grace_until = null; }
        else if (obj.status === 'past_due') patch.grace_until = new Date(Math.max(Date.now(), Date.parse(rec.paid_until || '') || 0) + GRACE_DAYS * DAY).toISOString();
        else if (['canceled', 'unpaid', 'incomplete_expired'].includes(obj.status)) { patch.grace_until = null; }
        break;
      }
      case 'customer.subscription.deleted':
        patch.status = 'canceled'; patch.cancel_at_period_end = false; patch.grace_until = null;
        // paid_until stays: they keep what they paid for.
        break;
      case 'invoice.paid': {
        const end = iso(obj.lines?.data?.[0]?.period?.end);
        patch.status = 'active'; patch.grace_until = null;
        if (end) patch.paid_until = end;
        break;
      }
      case 'invoice.payment_failed':
        patch.status = 'past_due';
        patch.grace_until = new Date(Date.now() + GRACE_DAYS * DAY).toISOString();
        break;
      default:
        return Response.json({ ok: true, ignored: ev.type });
    }
    await svc.entities.BillingAccount.update(rec.id, patch);
    return Response.json({ ok: true });
  } catch (e: any) {
    console.log('[stripeWebhook] error', e?.message);
    return Response.json({ error: 'failed' }, { status: 500 });
  }
}
