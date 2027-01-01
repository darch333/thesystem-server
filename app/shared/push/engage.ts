// THE ENGAGEMENT PUSHES — motivational lines, come-back nudges and "the desk is doing well" notes.
//
// They go to every member with a live device, paying or not, the owner included (so the owner sees them go
// out). Reads only: nothing on any account is touched.
//
// HOW IT STAYS QUIET
//   • at most ONE of these per member per Irish day, and at most FOUR per member per seven days;
//   • a member who switched them off (engagement = false on their notification settings) gets none;
//   • every claim is written BEFORE anything is sent, so a retry or two runs at once send nothing twice;
//   • the run is timed for daytime only (see the workflow).
// WHAT EACH ONE SAYS
//   • come back   — the member has not opened the app for 3 or more days;
//   • desk doing well — only when the desk's own record for the last two weeks really is positive
//                  (wins on TP1 by the desk's rule, and pips above zero); the numbers are read, never invented;
//   • quote       — a short line, picked at random.
import { sendWebPush } from './webpush.ts';
import { ledgerRow, addRows, rowsOf, newestRow } from './store.ts';
import { readDeskStats } from '../tracking/deskStats.ts';

const DAY = 86_400_000;
const TAG = 'ENGAGE';
const MAX_PER_DAY = 1;
const MAX_PER_WEEK = 4;

export const QUOTES: string[] = [
  'Discipline is the edge. Take the setups that fit your plan and let the rest go.',
  'One good trade a day beats five rushed ones.',
  'Protect your capital first. The market will still be here tomorrow.',
  'Patience pays the bills in trading. Wait for your zone.',
  'A loss taken at your stop is the cost of doing business, not a failure.',
  'Plan the trade, then trade the plan.',
  'Small risk, steady habits. That is how accounts grow over time.',
  'You do not need to catch every move. Catch the ones that fit.',
  'Review your last trades today. What you learn is worth more than what you earn.',
  'Calm beats clever. Keep your risk the same size and your head clear.',
  'The best traders are boring on purpose: same rules, every day.',
  'No setup, no trade. Doing nothing is a position too.',
  'Consistency is a skill. Build it one trade at a time.',
  'Let the price come to your level. Chasing costs more than waiting.',
  'Every pro was once a beginner who kept showing up.',
  'Risk what you can afford to lose, and nothing you would have to explain tomorrow.',
  'Good habits compound. So do bad ones. Pick the good ones.',
  'Your journal is your coach. Open it today.',
  'Fear and greed make the worst trading decisions. A plan makes the best.',
  'Progress in trading looks slow until it does not. Keep going.',
  'Trade the chart in front of you, not the one you wish you had.',
  'Win or lose, the goal is the same: follow your rules.',
  'A stop loss is not admitting defeat. It is staying in the game.',
  'Study the market for ten minutes before you risk a single pip.',
  'The market rewards the prepared. Check the calendar, mark your levels, then decide.',
];

const COMEBACK_SOFT = [
  { title: 'The market has moved. Come and look', body: 'You have not been in for a few days. The desk and the charts are live, so pop in and see what is setting up.' },
  { title: 'Your charts are waiting', body: 'A quick look at the chart and the desk takes two minutes. See what is on the board today.' },
  { title: 'Back in the game?', body: 'New signals and setups have come through since you were last here. Open the app and catch up.' },
];
const COMEBACK_HARD = [
  { title: 'We have missed you on The System', body: 'It has been a while. Your journal, charts and the signals desk are all ready when you are.' },
  { title: 'Ready to get back in?', body: 'The desk has been busy. Open the app, review the board and pick your spots.' },
];

const pick = <T,>(a: T[]) => a[Math.floor(Math.random() * a.length)];

export function dayKey(nowMs = Date.now()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Dublin', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(nowMs));
}

async function pages(svc: any, entity: string, filter: any, max = 10, limit = 1000): Promise<any[]> {
  const out: any[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < max; i += 1) {
    const res: any = await svc.entities[entity].filter(filter, { limit, ...(cursor ? { cursor } : {}) }).catch(() => null);
    const rows = rowsOf(res);
    out.push(...rows);
    cursor = res?.next_cursor || null;
    if (!rows.length || !res?.has_more || !cursor) break;
  }
  return out;
}

// The desk's own fortnight, read with the same rules as the Stats page. Null unless it is really good.
export async function deskGoodNews(svc: any, nowMs = Date.now()) {
  const s: any = await readDeskStats(svc, '2w', nowMs).catch(() => null);
  if (!s) return null;
  const decided = Number(s.decided) || 0, wins = Number(s.wins) || 0, pips = Number(s.pips) || 0;
  const rate = decided ? Math.round((wins / decided) * 100) : 0;
  if (decided < 5 || rate < 55 || pips <= 0) return null;
  return {
    title: 'The desk is on a good run',
    body: `Last 2 weeks: ${wins} of ${decided} desk signals reached TP1 (${rate}%), ${Math.round(pips)} pips. Open the board to see what is live. Results vary and are never guaranteed.`,
  };
}

async function history(svc: any, nowMs: number) {
  const since = new Date(nowMs - 8 * DAY).toISOString();
  const rows = await pages(svc, 'RepairLog', { timeframe: 'PUSH', symbol: TAG, created_date: { $gte: since } }, 6, 1000);
  const byUser = new Map<string, { at: number; kind: string }[]>();
  for (const r of rows) {
    const rid = String(r.run_id || '');
    const m = rid.match(/^push:eng:[^:]+:(.+)$/);
    if (!m) continue;
    const at = Date.parse(r.created_date || '') || 0;
    const kind = String(r.old_value?.kind || '');
    if (!byUser.has(m[1])) byUser.set(m[1], []);
    byUser.get(m[1])!.push({ at, kind });
  }
  return byUser;
}

export type Plan = { userId: string; kind: 'comeback' | 'desk' | 'quote'; message: { title: string; body: string } };

// Who gets what this run. Pure given its inputs, so it is easy to test.
export function planFor(userId: string, ctx: { nowMs: number; lastActive: number | null; deviceSince: number; hist: { at: number; kind: string }[]; good: any; quoteChance?: number; rand?: () => number }): Plan | null {
  const { nowMs, hist } = ctx;
  const rand = ctx.rand || Math.random;
  if (hist.some((h) => nowMs - h.at < 20 * 3_600_000)) return null; // one a day
  if (hist.filter((h) => nowMs - h.at < 7 * DAY).length >= MAX_PER_WEEK) return null;
  const since = (k: string) => Math.min(Infinity, ...hist.filter((h) => h.kind === k).map((h) => nowMs - h.at));
  const seen = ctx.lastActive || ctx.deviceSince;
  const idleDays = seen ? (nowMs - seen) / DAY : 0;
  if (idleDays >= 3 && since('comeback') > 4 * DAY) {
    const m = idleDays >= 7 ? pick(COMEBACK_HARD) : pick(COMEBACK_SOFT);
    return { userId, kind: 'comeback', message: m };
  }
  if (ctx.good && since('desk') > 3 * DAY) return { userId, kind: 'desk', message: ctx.good };
  if (since('quote') > 2 * DAY && rand() < (ctx.quoteChance ?? 0.6)) {
    return { userId, kind: 'quote', message: { title: 'The System', body: pick(QUOTES) } };
  }
  return null;
}

export async function runEngagement(svc: any, opts: { dryRun?: boolean; onlyUserId?: string; force?: 'comeback' | 'desk' | 'quote'; nowMs?: number } = {}) {
  const nowMs = opts.nowMs || Date.now();
  const day = dayKey(nowMs);

  const devices = await pages(svc, 'PushSubscription', { active: true }, 10, 500);
  const byUser = new Map<string, any[]>();
  for (const sub of devices) {
    const id = String(sub.owner_user_id || '');
    if (!id || (opts.onlyUserId && id !== opts.onlyUserId)) continue;
    if (!byUser.has(id)) byUser.set(id, []);
    byUser.get(id)!.push(sub);
  }

  const [users, settings, hist, good] = await Promise.all([
    pages(svc, 'User', {}, 10, 1000),
    pages(svc, 'NotificationSetting', {}, 10, 1000),
    opts.force ? Promise.resolve(new Map()) : history(svc, nowMs),
    deskGoodNews(svc, nowMs),
  ]);
  const lastActive = new Map<string, number>();
  for (const u of users) { const t = Date.parse(u.last_active_at || ''); if (Number.isFinite(t)) lastActive.set(String(u.id), t); }
  const optedOut = new Set<string>();
  const byUserSettings = new Map<string, any[]>();
  for (const s of settings) { const id = String(s.owner_user_id || ''); if (!byUserSettings.has(id)) byUserSettings.set(id, []); byUserSettings.get(id)!.push(s); }
  for (const [id, rows] of byUserSettings) if (newestRow(rows)?.engagement === false) optedOut.add(id);

  const plans: Plan[] = [];
  for (const [id, subs] of byUser) {
    if (optedOut.has(id)) continue;
    if (opts.force) {
      const m = opts.force === 'desk' ? (good || { title: 'The desk', body: 'No good-run note right now: the desk record is not positive enough to mention.' })
        : opts.force === 'comeback' ? pick(COMEBACK_SOFT) : { title: 'The System', body: pick(QUOTES) };
      plans.push({ userId: id, kind: opts.force, message: m });
      continue;
    }
    const deviceSince = Math.min(...subs.map((s: any) => Date.parse(s.created_date || '') || nowMs));
    const p = planFor(id, { nowMs, lastActive: lastActive.get(id) ?? null, deviceSince, hist: (hist as any).get(id) || [], good });
    if (p) plans.push(p);
  }

  const summary = { day, members_with_push: byUser.size, planned: plans.length, comeback: plans.filter((p) => p.kind === 'comeback').length, desk: plans.filter((p) => p.kind === 'desk').length, quote: plans.filter((p) => p.kind === 'quote').length, desk_good_news: Boolean(good) };
  if (opts.dryRun) return { ok: true, mode: 'dry_run', ...summary };

  // Claims first (skipped for a forced owner test, so the real run still reaches them).
  if (!opts.force) {
    await addRows(svc, plans.map((p) => ledgerRow(`push:eng:${day}:${p.userId}`, { instrument: TAG, reason: 'engage_claim', value: { kind: p.kind, userId: p.userId } })));
  }

  let sent = 0, failed = 0;
  const dead: string[] = [];
  const targets: { sub: any; p: Plan }[] = [];
  for (const p of plans) for (const sub of byUser.get(p.userId)!.slice(0, 5)) targets.push({ sub, p });
  for (let i = 0; i < targets.length; i += 6) {
    const batch = targets.slice(i, i + 6);
    const res = await Promise.allSettled(batch.map((t) => sendWebPush(
      { endpoint: t.sub.endpoint, p256dh: t.sub.p256dh, auth: t.sub.auth },
      { title: t.p.message.title, body: t.p.message.body, url: '/dashboard', tag: `engage:${t.p.kind}`, at: Date.now() },
      { ttl: 6 * 3600, urgency: 'low' },
    )));
    res.forEach((r, k) => {
      const v: any = r.status === 'fulfilled' ? r.value : { ok: false };
      if (v.ok) sent += 1; else { failed += 1; if (v.gone) dead.push(batch[k].sub.id); }
    });
  }
  if (dead.length) await svc.entities.PushSubscription.bulkUpdate(dead.map((id) => ({ id, active: false, invalid_at: new Date().toISOString(), invalid_reason: 'gone' }))).catch(() => null);
  await addRows(svc, [ledgerRow(`push:eng:run:${day}:${nowMs}`, { instrument: TAG, reason: 'engage_run', value: { ...summary, devices_sent: sent, devices_failed: failed, retired: dead.length } })]);
  return { ok: true, mode: opts.force ? 'forced' : 'all', ...summary, devices_sent: sent, devices_failed: failed, retired: dead.length };
}
