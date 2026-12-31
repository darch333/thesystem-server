// WHERE EVERYTHING ABOUT PUSH LIVES, IN THE THREE PLACES IT IS ALLOWED TO:
// the subscriptions, the member's three switches, and the one log the app
// already keeps (RepairLog), which holds the send ledger.
//
// The ledger is what makes a notification happen exactly once. Every guard is a
// run_id written BEFORE anything is sent:
//
//   push:evt:<kind>:<eventId>          a claim on the event itself
//   push:win:<kind>:<user>:<window>    a claim on that member's window for that kind
//   push:q:<kind>:<user>:<eventId>     an event held back for the summary
//
// A retry, an overlapping poll or a restarted backend finds the claim already
// there and sends nothing — so the same signal can never reach a phone twice.
export const PUSH_TF = 'PUSH';
const DAY_MS = 24 * 60 * 60 * 1000;

export const KIND_PREF: Record<string, string> = {
  desk: 'signals_desk',
  scanner: 'market_scanner',
  challenge: 'challenge_trades',
  breakeven: 'trade_breakeven',
  target: 'trade_targets',
  stoprisk: 'trade_stop_risk',
  deskupdate: 'desk_updates',
};

// Every switch a member can turn off. No row means all of them are on.
export const SWITCH_FIELDS = [
  'signals_desk',
  'market_scanner',
  'challenge_trades',
  'trade_breakeven',
  'trade_targets',
  'trade_stop_risk',
  'desk_updates',
];

export const NEWS_LEADS = [5, 10, 15, 30];
export const NEWS_CURRENCIES = ['USD', 'EUR', 'GBP', 'JPY', 'AUD', 'CAD', 'CHF', 'NZD'];

export const rowsOf = (page: any): any[] => (Array.isArray(page) ? page : page?.items || []);

export type Person = { userId: string; subs: any[] };

// Every push ledger line written in the last day. One read per dispatch, so the
// guards are decided in memory and written in one batch.
export async function ledgerToday(svc: any): Promise<any[]> {
  const since = new Date(Date.now() - DAY_MS).toISOString();
  const page = await svc.entities.RepairLog
    .filter({ timeframe: PUSH_TF, created_date: { $gte: since } }, { limit: 2000, sort: '-created_date' })
    .catch(() => null);
  return rowsOf(page);
}

export function ledgerRow(runId: string, row: any) {
  return {
    symbol: String(row?.instrument || 'PUSH').slice(0, 40),
    timeframe: PUSH_TF,
    action: row?.action || 'kept',
    reason: String(row?.reason || 'log').slice(0, 80),
    run_id: runId,
    bars: Number(row?.bars) || 0,
    old_value: row?.value && typeof row.value === 'object' ? row.value : null,
    new_value: row?.detail && typeof row.detail === 'object' ? row.detail : null,
  };
}

export function addRows(svc: any, rows: any[]) {
  if (!rows.length) return Promise.resolve(null);
  return svc.entities.RepairLog.bulkCreate(rows.slice(0, 500)).catch(() => null);
}

// A member can end up with more than one settings row (two saves landing at once). The newest one is the one that counts.
const stamp = (r: any) => Date.parse(r?.updated_at || r?.updated_date || r?.created_date || '') || 0;
export const newestRow = (rows: any[]) => (rows || []).reduce((best: any, r: any) => (!best || stamp(r) >= stamp(best) ? r : best), null);

// The member's switches. No row means every type is on — nothing is ever
// switched off for someone who has not touched the settings.
export async function prefsFor(svc: any, userId: string) {
  const page = await svc.entities.NotificationSetting
    .filter({ owner_user_id: userId }, { limit: 20 })
    .catch(() => null);
  const row = newestRow(rowsOf(page));
  const prefs: any = { has_row: Boolean(row), id: row?.id || null };
  for (const field of SWITCH_FIELDS) prefs[field] = row ? row[field] !== false : true;
  // Economic-news alerts are opt-in: off until the member switches them on and picks currencies.
  prefs.news_alerts = row?.news_alerts === true;
  prefs.news_currencies = Array.isArray(row?.news_currencies) ? row.news_currencies.map(String) : [];
  prefs.news_lead_min = NEWS_LEADS.includes(Number(row?.news_lead_min)) ? Number(row.news_lead_min) : 15;
  return prefs;
}

export async function savePrefs(svc: any, userId: string, patch: any) {
  const clean: any = {};
  for (const field of SWITCH_FIELDS) {
    if (patch?.[field] !== undefined) clean[field] = patch[field] === true;
  }
  if (patch?.news_alerts !== undefined) clean.news_alerts = patch.news_alerts === true;
  if (Array.isArray(patch?.news_currencies)) {
    clean.news_currencies = [...new Set(patch.news_currencies.map((c: any) => String(c).toUpperCase()))].filter((c: any) => NEWS_CURRENCIES.includes(c));
  }
  if (patch?.news_lead_min !== undefined && NEWS_LEADS.includes(Number(patch.news_lead_min))) clean.news_lead_min = Number(patch.news_lead_min);
  const page = await svc.entities.NotificationSetting
    .filter({ owner_user_id: userId }, { limit: 20 })
    .catch(() => null);
  const row = newestRow(rowsOf(page));
  const fresh: any = { owner_user_id: userId, updated_at: new Date().toISOString() };
  const saved = row
    ? await svc.entities.NotificationSetting.update(row.id, { ...clean, updated_at: fresh.updated_at })
    : await svc.entities.NotificationSetting.create({
        ...fresh,
        ...Object.fromEntries(SWITCH_FIELDS.map((f) => [f, clean[f] ?? true])),
      });
  return saved;
}

// The live devices of ONE member — the only devices a personal trade alert
// may ever reach.
export async function subsFor(svc: any, userId: string): Promise<any[]> {
  const page = await svc.entities.PushSubscription
    .filter({ owner_user_id: userId, active: true }, { limit: 20 })
    .catch(() => null);
  return rowsOf(page);
}

// Everyone with at least one live device and that type switched on.
export async function listeners(svc: any, kind: string): Promise<Person[]> {
  const pref = KIND_PREF[kind];
  const [subPage, setPage] = await Promise.all([
    svc.entities.PushSubscription.filter({ active: true }, { limit: 5000 }).catch(() => null),
    svc.entities.NotificationSetting.list({ limit: 5000 }).catch(() => null),
  ]);
  const subs = rowsOf(subPage);
  const settings = new Map<string, any>();
  for (const s of rowsOf(setPage)) {
    const id = String(s.owner_user_id);
    if (!settings.has(id) || stamp(s) >= stamp(settings.get(id))) settings.set(id, s);
  }
  const byUser = new Map<string, any[]>();
  for (const sub of subs) {
    const id = String(sub.owner_user_id || '');
    if (!id) continue;
    if (!byUser.has(id)) byUser.set(id, []);
    byUser.get(id)!.push(sub);
  }
  const out: Person[] = [];
  for (const [userId, list] of byUser) {
    const setting = settings.get(userId);
    if (setting && setting[pref] === false) continue;
    out.push({ userId, subs: list });
  }
  return out;
}

export function deviceLabel(ua: string) {
  const s = String(ua || '');
  const phone = /iPhone/i.test(s) ? 'iPhone' : /iPad/i.test(s) ? 'iPad' : /Android/i.test(s) ? 'Android' : 'Computer';
  const browser = /Edg\//i.test(s) ? 'Edge' : /Chrome\//i.test(s) ? 'Chrome' : /Firefox/i.test(s) ? 'Firefox' : /Safari/i.test(s) ? 'Safari' : 'browser';
  return `${phone} · ${browser}`;
}