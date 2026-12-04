// ── The one-off reconnect run: who it tries, and who it never tries ────────
//
// PURE DECISIONS ONLY: no relay call, no entity read, no write, no session.
//
// The run makes ONE pass over the accounts that have failed to connect. Each
// account is tried once, one at a time, through the EXISTING ensureFxSession
// path the Session Keeper and Repair connections already call, with the
// account's own stored password and its pinned proxy. Nothing about that path
// changes here: no tries, no waits, no locks, no proxy assignment.
//
// A retry cannot fix refused credentials, a server name the app does not
// recognise (or a demo server), or a password that is missing or cannot be
// decrypted — so those accounts are never attempted at all. They go straight to
// the notification, and their member is asked to check their details.

export const MAX_PER_TICK = 5;
export const GAP_MS = 20_000;
export const MAX_TICKS = 60;
export const TOUCH_MS = 10 * 60 * 1000;
export const TICK_BUDGET_MS = 4 * 60 * 1000;
export const NOTIFY_KEEP = 400;
export const NOTIFY_DAY_MS = 24 * 60 * 60 * 1000;

// The notification window, Europe/Dublin: 08:00 up to (not including) 22:00.
export const WINDOW_START_HOUR = 8;
export const WINDOW_END_HOUR = 22;

export const CONNECT_URL = '/dashboard?section=autocopier';
export const NOTIFY_TITLE = 'MT5 connection';

export const MSG_NOT_CONNECTED =
  "Your MT5 account isn't connected. Open the app and reconnect your MT5 account.";
export const MSG_DETAILS =
  'Your MT5 details may need updating. Open the app and check your login, server and trading password.';

// The StarTrader server names the app knows. A name outside this set is treated
// as unverified — the member is asked to check it rather than the run trying a
// typo. The -MT5 suffix the broker also accepts is allowed.
const BASE_SERVERS = [
  'startraderfinancial-live',
  'startraderfinancial-live2',
  'startraderfinancial-live3',
  'startraderfinancial-live4',
  'startraderfinancial-live5',
  'startraderfinancial-live7',
  'startraderfinancial-live8',
  'startraderfinancial-demo',
  'startrader-live',
];

export function isKnownServer(raw: any): boolean {
  const s = String(raw ?? '').trim().toLowerCase().replace(/\s+/g, '');
  if (!s) return false;
  const base = s.endsWith('-mt5') ? s.slice(0, -4) : s;
  return BASE_SERVERS.includes(base);
}

export function isDemoServer(raw: any): boolean {
  return /demo/i.test(String(raw ?? ''));
}

// A refused login: only the member can fix it.
export const CREDENTIALS =
  /invalid|unauthori[sz]ed|authori[sz]ation\s*fail|auth(entication)?\s*fail|wrong\s+password|login\s*fail|credential|refused/i;

export type Failure = 'transient' | 'credentials' | 'server' | 'no_password' | 'unknown';

export function classifyFailure(input: {
  server?: any;
  message?: any;
  status?: number;
  hasPassword?: boolean;
  hasSession?: boolean;
}): Failure {
  const status = Number(input?.status) || 0;
  const message = String(input?.message ?? '');
  if (input?.hasPassword === false) return 'no_password';
  if (!isKnownServer(input?.server) || isDemoServer(input?.server)) return 'server';
  if (status === 401 || status === 403 || CREDENTIALS.test(message)) return 'credentials';
  // No stored answer at all and no session: a stale or missing session.
  if (!message && input?.hasSession === false) return 'transient';
  return 'unknown';
}

// The Irish hour, 0–23, whatever the machine's own timezone is.
export function dublinHour(now: number): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Dublin',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(now));
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
  return ((hour % 24) + 24) % 24;
}

export function insideWindow(now: number): boolean {
  const hour = dublinHour(now);
  return hour >= WINDOW_START_HOUR && hour < WINDOW_END_HOUR;
}

export function alreadyNotified(map: Record<string, string> | null | undefined, memberId: string, now: number): boolean {
  const at = Date.parse(String(map?.[memberId] ?? '')) || 0;
  return at > 0 && now - at < NOTIFY_DAY_MS;
}

export type Account = {
  id: string;
  member: string;
  memberId: string;
  server: string;
  status: string;
  sessionId: string;
  error: string;
  touchedMs: number;
  hasPassword: boolean;
  proxyLabel: string;
  deliberate: boolean;
  liveTesting: boolean;
};

export type Ctx = {
  approved: boolean;
  staff: boolean;
  inFlight: boolean;
  engineAccount: boolean;
};

export type Entry = {
  account_id: string;
  user_id: string;
  member: string;
  state: 'queued' | 'notify';
  reason: string;
  message: string;
};

// The queue: every account that failed to connect (an error state, or no
// session has ever been held), minus everything a reconnect must never touch.
export function buildQueue(input: {
  accounts: Account[];
  ctxFor: (a: Account) => Ctx;
}): { attempt: Entry[]; notify: Entry[]; skipped: number } {
  const attempt: Entry[] = [];
  const notify: Entry[] = [];
  let skipped = 0;

  for (const a of input.accounts || []) {
    const ctx = input.ctxFor(a);
    const base = { account_id: a.id, user_id: a.memberId, member: a.member };

    if (!ctx.approved) { skipped += 1; continue; }
    if (ctx.staff) { skipped += 1; continue; }
    if (a.deliberate) { skipped += 1; continue; }
    if (ctx.engineAccount) { skipped += 1; continue; }
    if (a.liveTesting) { skipped += 1; continue; }
    if (ctx.inFlight) { skipped += 1; continue; }
    if (a.status === 'blocked') { skipped += 1; continue; }
    if (a.sessionId && a.status === 'connected') { skipped += 1; continue; }
    // Not a failed account: neither in an error state nor missing a session.
    if (a.status !== 'error' && a.sessionId) { skipped += 1; continue; }

    const failure = classifyFailure({
      server: a.server,
      message: a.error,
      hasPassword: a.hasPassword,
      hasSession: Boolean(a.sessionId),
    });

    if (failure === 'no_password') {
      notify.push({ ...base, state: 'notify', reason: 'No usable stored password', message: MSG_DETAILS });
      continue;
    }
    if (failure === 'server') {
      notify.push({
        ...base,
        state: 'notify',
        reason: isDemoServer(a.server) ? 'A demo server' : 'A server name the app does not recognise',
        message: MSG_DETAILS,
      });
      continue;
    }
    if (failure === 'credentials') {
      notify.push({ ...base, state: 'notify', reason: 'The broker refused the credentials', message: MSG_DETAILS });
      continue;
    }

    attempt.push({ ...base, state: 'queued', reason: '', message: '' });
  }

  return { attempt, notify, skipped };
}