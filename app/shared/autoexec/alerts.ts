// ── Auto execution: the owner's alerts, and every admin's beside them ───────
//
// Every decision this engine makes is told to the owner and to EVERY ADMIN —
// the same note, on every one of their own devices, and to nobody else:
//
//   • one push to the OWNER'S devices and to each admin's own devices (the
//     owner/admin-only `autoexec` alert type — no member's subscription is ever
//     read, and no member setting can silence or receive it), and
//   • one line in the auto-execution alert log the panel shows.
//
// A burst is grouped: the first note in a 60-second window pushes, the rest are
// written to the log and counted, and the next window says how many were held.
// An urgent alert (an unprotected position) is NEVER grouped and is repeated
// once a minute while it stands — the caller decides the repeat, this module
// only refuses to swallow it.
//
// No alert ever carries the login, the password, the server or a session id:
// only an instrument, a direction, a price, a size and plain words.

import { ALERT_TF, ALERT_URL, OWNER_USER_ID, TIMING } from './config.ts';
import { sendWebPush } from '../push/webpush.ts';
import { mainAdminRows } from '../access/mainadmins.ts';

const rowsOf = (page: any): any[] => (Array.isArray(page) ? page : page?.items || []);

// The one test seam: a proof run counts pushes instead of waking a phone.
let pushSender: any = sendWebPush;
export function __setPushForTests(fn: any) {
  pushSender = fn || sendWebPush;
}

// The owner's alert ledger for the last day: the dedupe source and the history
// the panel reads.
export async function alertLog(svc: any, limit = 2000): Promise<any[]> {
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  try {
    const page = await svc.entities.RepairLog.filter(
      { timeframe: ALERT_TF, created_date: { $gte: since } },
      { limit, sort: '-created_date' },
    );
    return rowsOf(page);
  } catch {
    return [];
  }
}

export async function readAlertHistory(svc: any, limit = 15): Promise<any[]> {
  return (await alertLog(svc, limit)).slice(0, limit);
}

function alertRow(eventKey: string, alert: any) {
  return {
    symbol: 'AUTOEXEC',
    timeframe: ALERT_TF,
    action: 'kept',
    reason: String(alert?.type || 'note').slice(0, 80),
    run_id: eventKey,
    bars: 0,
    old_value: {
      title: String(alert?.title || '').slice(0, 120),
      body: String(alert?.body || '').slice(0, 400),
      urgent: Boolean(alert?.urgent),
      order_id: alert?.orderId || null,
      instrument: alert?.instrument || null,
    },
    new_value: null,
  };
}

// WHO GETS AN AUTO-EXECUTION NOTE: the owner, and every admin. The list is the
// admin role, the owner, and the owner's main admins — held for five minutes,
// because one pass can alert several times and a role only changes when the
// owner changes it. Anyone who is not the owner and not an admin is never in it.
const STAFF_TTL_MS = 5 * 60_000;
let staffCache: { at: number; ids: string[] } = { at: 0, ids: [String(OWNER_USER_ID)] };

async function staffIds(svc: any): Promise<string[]> {
  if (staffCache.at && Date.now() - staffCache.at < STAFF_TTL_MS) return staffCache.ids;
  const ids = new Set<string>([String(OWNER_USER_ID)]);
  try {
    const page = await svc.entities.User.filter({ role: 'admin' }, { limit: 200 });
    rowsOf(page).forEach((u: any) => u?.id && ids.add(String(u.id)));
  } catch {
    /* the owner still gets every note */
  }
  try {
    (await mainAdminRows(svc)).forEach((r: any) => r?.user_id && ids.add(String(r.user_id)));
  } catch {
    /* same */
  }
  staffCache = { at: Date.now(), ids: [...ids] };
  return staffCache.ids;
}

// Every admin's own devices, the owner's among them. One row per device.
async function staffDevices(svc: any): Promise<any[]> {
  const ids = await staffIds(svc);
  try {
    const page = await svc.entities.PushSubscription.filter(
      { active: true, owner_user_id: { $in: ids } },
      { limit: 60 },
    );
    const seen = new Set<string>();
    return rowsOf(page).filter((s: any) => {
      const endpoint = String(s?.endpoint || '');
      if (!endpoint || seen.has(endpoint)) return false;
      seen.add(endpoint);
      return true;
    });
  } catch {
    return [];
  }
}

async function pushStaff(svc: any, alert: any, title: string, body: string): Promise<{ sent: number; devices: number }> {
  const subs = await staffDevices(svc);
  if (!subs.length) return { sent: 0, devices: 0 };
  let sent = 0;
  for (const sub of subs.slice(0, 40)) {
    try {
      const res = await pushSender(
        { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth },
        {
          title: String(title).slice(0, 80),
          body: String(body).slice(0, 200),
          url: ALERT_URL,
          tag: `autoexec:${String(alert?.type || 'note')}`,
          at: Date.now(),
        },
        { ttl: 900, urgency: alert?.urgent ? 'high' : 'normal' },
      );
      if (res?.ok) sent += 1;
    } catch {
      /* a phone that cannot be reached never stops the engine */
    }
  }
  return { sent, devices: subs.length };
}

// One alert. Safe to call twice with the same eventKey: the row is the claim.
export async function alertOwner(
  svc: any,
  alert: any,
): Promise<{ ok: boolean; pushed: boolean; deduped?: boolean }> {
  const type = String(alert?.type || 'note');
  const eventKey = `autoexec:alert:${type}:${String(alert?.eventId || alert?.orderId || '')}`;
  if (!alert?.eventId && !alert?.orderId) return { ok: false, pushed: false };

  // ONE small read, for exactly the keys this alert can collide with. Reading the
  // whole day's log here — up to 2,000 rows on every alert — is what made a pass,
  // and the run lock behind it, slow enough to miss the next signal.
  const windowId = Math.floor(Date.now() / TIMING.alertGroupMs);
  const windowKey = `autoexec:group:${windowId}`;
  const heldKey = `autoexec:group:${windowId}:held`;
  const previousKey = `autoexec:group:${windowId - 1}:held`;
  const page = await svc.entities.RepairLog
    .filter(
      { timeframe: ALERT_TF, run_id: { $in: [eventKey, windowKey, heldKey, previousKey] } },
      { limit: 10 },
    )
    .catch(() => ({ items: [] }));
  const existing = rowsOf(page);
  const seen = new Set(existing.map((r: any) => String(r.run_id || '')));
  if (seen.has(eventKey)) return { ok: true, pushed: false, deduped: true };

  const urgent = alert?.urgent === true;
  const title = String(alert?.title || 'Auto execution');
  const body = String(alert?.body || '');

  const rows: any[] = [alertRow(eventKey, { ...alert, type })];

  // Urgent — and a note marked `immediate`, used when the engine is running
  // degraded (the price stream is down): its own push, never grouped, never
  // held, so it is never swallowed behind a routine note.
  if (urgent || alert?.immediate === true) {
    const out = await pushStaff(svc, alert, title, body);
    await svc.entities.RepairLog.bulkCreate(rows).catch(() => null);
    return { ok: true, pushed: out.sent > 0 };
  }

  // Notes: at most one push per window, the rest held and counted.
  if (seen.has(windowKey)) {
    const heldRow = existing.find((r: any) => String(r.run_id || '') === heldKey);
    rows.push({
      ...alertRow(heldKey, { ...alert, type }),
      bars: Number(heldRow?.bars || 0) + 1,
    });
    await svc.entities.RepairLog.bulkCreate(rows).catch(() => null);
    return { ok: true, pushed: false };
  }

  // A new window: how much was held in the one before it?
  const previousHeld = existing.find((r: any) => String(r.run_id || '') === previousKey);
  const held = Number(previousHeld?.bars || 0);
  const suffix = held > 0 ? ` (+${held} earlier ${held === 1 ? 'note' : 'notes'})` : '';

  rows.push(alertRow(windowKey, { ...alert, type }));
  const out = await pushStaff(svc, alert, title, `${body}${suffix}`);
  await svc.entities.RepairLog.bulkCreate(rows).catch(() => null);
  return { ok: true, pushed: out.sent > 0 };
}

// Would an urgent repeat be allowed now? The caller stores the last alert time
// on its own row, so a standing emergency is repeated once a minute and not on
// every 15-second pass.
export function urgentRepeatDue(lastAlertAt: any, nowMs = Date.now()): boolean {
  const at = Date.parse(String(lastAlertAt || '')) || 0;
  return !at || nowMs - at >= TIMING.urgentRepeatMs;
}

// The bucket an urgent repeat is keyed on: one per repeat window, so the ledger
// claim permits exactly one repeat a minute.
export function urgentBucket(nowMs = Date.now()): number {
  return Math.floor(nowMs / Math.max(1, TIMING.urgentRepeatMs));
}