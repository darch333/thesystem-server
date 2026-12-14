// Billing state for one member: 14-day free trial (no card), then $10/month.
//
// Nothing here talks to Stripe. The Stripe webhook (functions/stripeWebhook) is what writes
// paid_until onto the member's BillingAccount record; this file only READS that record and decides.
//
// SWITCH: nothing is enforced and no trial clock starts until the server setting BILLING_ENFORCE=1.
// Staff (admins, IBs, group leads) are never billed. A member can also be excused with exempt=true on their record.

import { secrets } from "base44:runtime";

export const TRIAL_DAYS = 14;
export const GRACE_DAYS = 3;
const DAY = 86_400_000;

// BILLING_ENFORCE=1 bills everyone. BILLING_ENFORCE=test bills ONLY the emails listed in BILLING_TEST_EMAILS
// (comma separated) and bills them even if they are staff, so the owner can try the whole flow on their own login.
export const testEmails = () => String(secrets.get("BILLING_TEST_EMAILS") || "").toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
export const isTester = (user: any) => String(secrets.get("BILLING_ENFORCE") || "") === "test" && testEmails().includes(String(user?.email || "").toLowerCase());
export const enforcing = (user?: any) => String(secrets.get("BILLING_ENFORCE") || "") === "1" || (user ? isTester(user) : false);

export type BillingView = {
  enforced: boolean;
  locked: boolean;
  state: "off" | "exempt" | "trial" | "paid" | "grace" | "expired";
  trial_ends_at: string | null;
  paid_until: string | null;
  days_left: number | null;
  status: string | null;
  cancel_at_period_end: boolean;
  has_subscription: boolean;
};

const view = (o: Partial<BillingView>): BillingView => ({
  enforced: true, locked: false, state: "off", trial_ends_at: null, paid_until: null, days_left: null,
  status: null, cancel_at_period_end: false, has_subscription: false, ...o,
});

// Pure decision from a record and a clock, so it can be tested without a database.
export function decide(rec: any, now: number, opts: { exempt?: boolean } = {}): BillingView {
  if (opts.exempt || rec?.exempt === true) return view({ state: "exempt" });
  const trialEnd = Date.parse(rec?.trial_ends_at || "");
  const paidUntil = Date.parse(rec?.paid_until || "");
  const graceUntil = Date.parse(rec?.grace_until || "");
  const common = {
    trial_ends_at: rec?.trial_ends_at || null, paid_until: rec?.paid_until || null, status: rec?.status || null,
    cancel_at_period_end: rec?.cancel_at_period_end === true, has_subscription: !!rec?.stripe_subscription_id,
  };
  if (Number.isFinite(paidUntil) && paidUntil > now) {
    return view({ ...common, state: "paid", days_left: Math.ceil((paidUntil - now) / DAY) });
  }
  if (Number.isFinite(graceUntil) && graceUntil > now) {
    return view({ ...common, state: "grace", days_left: Math.ceil((graceUntil - now) / DAY) });
  }
  if (Number.isFinite(trialEnd) && trialEnd > now) {
    return view({ ...common, state: "trial", days_left: Math.ceil((trialEnd - now) / DAY) });
  }
  return view({ ...common, state: "expired", locked: true, days_left: 0 });
}

async function recordFor(svc: any, userId: string) {
  const page = await svc.entities.BillingAccount.filter({ user_id: userId }, { limit: 1 }).catch(() => ({ items: [] }));
  return (page?.items ?? page ?? [])[0] || null;
}

// The member's billing view. The first time an enforced member is seen, their trial clock starts.
export async function billingFor(svc: any, user: any, opts: { exempt?: boolean; now?: number } = {}): Promise<BillingView> {
  if (!enforcing(user)) return view({ enforced: false, state: "off" });
  const now = opts.now ?? Date.now();
  if (isTester(user)) opts = { ...opts, exempt: false };
  if (opts.exempt) return view({ state: "exempt" });
  let rec = await recordFor(svc, user.id);
  if (!rec) {
    try {
      rec = await svc.entities.BillingAccount.create({
        user_id: user.id, status: "trialing", trial_ends_at: new Date(now + TRIAL_DAYS * DAY).toISOString(),
      });
    } catch { rec = await recordFor(svc, user.id); }
  }
  return decide(rec, now, opts);
}

// For server endpoints that spend money or broker access: refuse when the trial is over and nothing is paid.
export async function assertNotLocked(svc: any, user: any, opts: { exempt?: boolean } = {}) {
  const v = await billingFor(svc, user, opts);
  if (v.locked) {
    return Response.json({ error: "Your free trial has ended. Subscribe to keep using The System.", code: "subscription_required" }, { status: 402 });
  }
  return null;
}
