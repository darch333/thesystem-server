// ECONOMIC-NEWS ALERTS. An opt-in push: "USD news in 15 min — CPI m/m", sent once per member per high-impact event.
//
// A member chooses the currencies and how far ahead (5, 10, 15 or 30 minutes). The calendar is the shared cached copy
// the news screen already reads (shared/news/forex.ts), so this pass never causes a relay read of its own. Each send is
// claimed in the push ledger BEFORE it goes out, so a retry or an overlapping run can never buzz a phone twice.
// Nothing here touches an account, an order or a session.
import { readForexNews } from '../news/forex.ts';
import { sendWebPush } from './webpush.ts';
import { ledgerToday, ledgerRow, addRows, rowsOf, NEWS_LEADS } from './store.ts';

const MAX_LEAD_MIN = Math.max(...NEWS_LEADS);
const CLAIM = 'push:news';

export function newsMessage(ev: any, minsLeft: number) {
  const bits = [ev.title];
  if (ev.forecast) bits.push(`Forecast ${ev.forecast}`);
  if (ev.previous) bits.push(`Previous ${ev.previous}`);
  return {
    title: `${ev.currency} news in ${Math.max(1, Math.round(minsLeft))} min`,
    body: bits.join(' · ').slice(0, 160),
    url: '/dashboard',
    tag: `news:${ev.id}`,
    at: Date.now(),
  };
}

// Which of these events does this member want right now? Pure, so it can be tested without a database.
export function dueFor(setting: any, events: any[], nowMs: number): { ev: any; minsLeft: number }[] {
  if (setting?.news_alerts !== true) return [];
  const currencies = new Set((Array.isArray(setting.news_currencies) ? setting.news_currencies : []).map((c: any) => String(c).toUpperCase()));
  if (!currencies.size) return [];
  const lead = NEWS_LEADS.includes(Number(setting.news_lead_min)) ? Number(setting.news_lead_min) : 15;
  return events
    .filter((ev) => ev.impact === 'high' && currencies.has(String(ev.currency).toUpperCase()))
    .map((ev) => ({ ev, minsLeft: (Number(ev.at) - nowMs) / 60000 }))
    .filter(({ minsLeft }) => minsLeft > 0 && minsLeft <= lead);
}

export async function runNewsAlerts(base44: any, svc: any, opts: { dryRun?: boolean; nowMs?: number } = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const news = await readForexNews(base44).catch(() => null);
  const events = (news?.events || []).filter((e: any) => e.impact === 'high' && e.at - nowMs > 0 && e.at - nowMs <= MAX_LEAD_MIN * 60000);
  if (!events.length) return { ok: true, events: 0, sent: 0, members: 0 };

  const [setPage, ledger] = await Promise.all([
    svc.entities.NotificationSetting.filter({ news_alerts: true }, { limit: 1000 }).catch(() => null),
    ledgerToday(svc),
  ]);
  const claimed = new Set(ledger.map((r: any) => String(r.run_id || '')).filter((k: string) => k.startsWith(CLAIM)));
  const settings = rowsOf(setPage);

  const wants: { userId: string; ev: any; minsLeft: number }[] = [];
  for (const s of settings) {
    for (const d of dueFor(s, events, nowMs)) {
      const key = `${CLAIM}:${d.ev.id}:${s.owner_user_id}`;
      if (!claimed.has(key)) wants.push({ userId: String(s.owner_user_id), ...d });
    }
  }
  if (opts.dryRun || !wants.length) return { ok: true, events: events.length, would_send: wants.length, sent: 0, dry_run: !!opts.dryRun };

  // Claims first, sends after.
  await addRows(svc, wants.map((w) => ledgerRow(`${CLAIM}:${w.ev.id}:${w.userId}`, { instrument: w.ev.currency, reason: 'news_claim', value: { title: w.ev.title } })));

  const userIds = [...new Set(wants.map((w) => w.userId))];
  const subPage = await svc.entities.PushSubscription.filter({ active: true, owner_user_id: { $in: userIds } }, { limit: 1000 }).catch(() => null);
  const subsBy = new Map<string, any[]>();
  for (const sub of rowsOf(subPage)) {
    const id = String(sub.owner_user_id);
    if (!subsBy.has(id)) subsBy.set(id, []);
    subsBy.get(id)!.push(sub);
  }
  let sent = 0, failed = 0;
  const dead: string[] = [];
  for (const w of wants) {
    for (const sub of (subsBy.get(w.userId) || []).slice(0, 6)) {
      const res: any = await sendWebPush({ endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth }, newsMessage(w.ev, w.minsLeft), { ttl: 600, urgency: 'high' }).catch(() => ({ ok: false }));
      if (res.ok) sent += 1; else { failed += 1; if (res.gone) dead.push(sub.id); }
    }
  }
  if (dead.length) await svc.entities.PushSubscription.bulkUpdate(dead.map((id) => ({ id, active: false, invalid_at: new Date().toISOString(), invalid_reason: 'gone' }))).catch(() => null);
  return { ok: true, events: events.length, members: userIds.length, sent, failed, retired: dead.length };
}

// A sample to the caller's own devices only.
export async function sendNewsTest(svc: any, userId: string) {
  const subs = rowsOf(await svc.entities.PushSubscription.filter({ owner_user_id: userId, active: true }, { limit: 20 }).catch(() => null));
  if (!subs.length) return { ok: false, error: 'No device of yours is enabled yet.' };
  const msg = { ...newsMessage({ id: 'test', currency: 'USD', title: 'Non-Farm Payrolls', forecast: '180K', previous: '175K' }, 15), title: 'USD news in 15 min · test', tag: 'selftest:news' };
  const results = [];
  for (const sub of subs.slice(0, 6)) results.push(await sendWebPush({ endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth }, msg, { ttl: 300 }));
  const ok = results.filter((r: any) => r.ok).length;
  return { ok: ok > 0, delivered: ok, devices: subs.length };
}
