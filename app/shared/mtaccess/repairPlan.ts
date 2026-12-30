// ── Who a repair press would touch, and why it would skip the rest ──────────
//
// Pure selection: no relay call, no entity write, no session. The preview
// renders exactly this list, and the press walks the same entries, so what the
// owner is shown is what the press would do.
//
// A member is a candidate when their account record is in error, or when they
// are approved with no session anywhere. Everything else is not stuck and is
// not listed at all. A candidate that must never be touched is still listed —
// with the reason — so nothing is silently missing from the preview.

export const BATCH_SIZE = 3;
export const BATCH_PAUSE_MS = 20_000;
export const MAX_PER_PRESS = 15;
// A press must finish with time to write its summary, so a new batch is only
// started while the press is still inside this budget. Anything left is picked
// up by the next press.
export const PRESS_BUDGET_MS = 100_000;
// A preview older than this no longer authorises a press.
export const PREVIEW_TTL_MS = 10 * 60 * 1000;

// No concurrent-session limit is documented by the relay. The platform now
// holds well over 100 live member sessions, so the old guess of 30 blocked every
// repair. 300 is assumed instead, stopping 10 short, leaving room for the engine,
// LIVE TESTING and the desk. A limit the relay itself states still wins, and a
// press still stops at once on a 429/502/504 or any session-limit reply.
export const ASSUMED_RELAY_CAP = 300;
export const CAP_HEADROOM = 10;

// The member has to act; retrying cannot fix a refused login.
export const CREDENTIALS_ISSUE =
  /invalid|unauthori[sz]ed|authori[sz]ation\s*fail|auth(entication)?\s*fail|wrong\s+password|login\s*fail|credential/i;

// The relay's generic 502 wording ("Proxy or broker connection/authentication
// failed") says nothing about the member's login, so it must not count as a
// refused password. Only the broker's own words (invalid account, bad login) do.
export const credentialsRefused = (text: string) =>
  CREDENTIALS_ISSUE.test(String(text || '').replace(/proxy or broker connection\/authentication failed/gi, ''));

// A reply that says the relay will not take another session. Matched against
// the relay's own words on the record, never against a bare status.
export const SESSION_LIMIT =
  /session[_\s-]?limit|too many (live |concurrent |open )?sessions|max(imum)?\s+(concurrent\s+)?sessions|concurrent\s+sessions?|sessions?\s+cap\b|no more sessions/i;

// A relay answer that means "stop the press now": throttled, or a gateway that
// tells us nothing about the account. 502 and 504 are an UNKNOWN outcome, never
// "not connected".
export const STOP_STATUSES = [429, 502, 504];

export const NEEDS_DETAILS = 'Needs the member to re-enter their details';

export type RepairRow = {
  owner: string;
  kind: 'account' | 'request';
  name: string;
  stuck_ms: number;
  last_error: string;
  has_password: boolean;
  action: string;
  skip_reason: string | null;
};

export type RepairJob = RepairRow & { record: any };

const str = (v: any) => (v === null || v === undefined ? '' : String(v));

// A stored error can only ever be shown if it cannot carry a login. Nothing in
// the app writes a login into session_error, and this is the belt on top.
export function scrub(text: any): string {
  return str(text)
    .replace(/\d{5,}/g, '•••')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
}

function stampMs(...values: any[]): number {
  for (const v of values) {
    const t = Date.parse(str(v)) || 0;
    if (t > 0) return t;
  }
  return 0;
}

// Why the press must stop, in the owner's words, or null to carry on.
export function stopReason(status: number, message: string): string | null {
  if (STOP_STATUSES.includes(Number(status))) return `The relay answered HTTP ${status} — the press stopped`;
  if (SESSION_LIMIT.test(str(message))) return 'The relay reported a session limit — the press stopped';
  return null;
}

export function buildRepairPlan(input: {
  requests: any[];
  accounts: any[];
  engineSessionId?: string;
  engineOpen?: number;
  inFlight?: Set<string> | string[];
  liveTestingLabel?: string;
  now?: number;
}): { rows: RepairRow[]; jobs: RepairJob[]; counts: any } {
  const now = Number(input.now) || Date.now();
  const engineSessionId = str(input.engineSessionId);
  const liveTestingLabel = str(input.liveTestingLabel) || 'LIVE TESTING';
  const inFlight =
    input.inFlight instanceof Set ? input.inFlight : new Set((input.inFlight || []).map((v: any) => str(v)));
  // The engine holds an open pair: its session is live and nothing may disturb
  // it, so no member is repaired on this press at all.
  const engineBusy = Number(input.engineOpen) > 0;

  const accountsOf = new Map<string, any[]>();
  for (const a of input.accounts || []) {
    const owner = str(a?.owner_user_id || a?.created_by_id);
    if (!owner) continue;
    if (!accountsOf.has(owner)) accountsOf.set(owner, []);
    accountsOf.get(owner)!.push(a);
  }

  // An account record carries a label ("MT5 Account"), not a person. The name
  // the member gave on their access request is the one the owner recognises, so
  // it is used wherever it is already in hand — no extra read.
  const requestName = new Map<string, string>();
  for (const r of input.requests || []) {
    const owner = str(r?.user_id);
    const name = str(r?.name);
    if (owner && name && !requestName.has(owner)) requestName.set(owner, name);
  }

  const entries: RepairJob[] = [];
  const seen = new Set<string>();

  // ── An account record in error ───────────────────────────────────────────
  for (const a of input.accounts || []) {
    if (a?.status !== 'error') continue;
    const owner = str(a.owner_user_id || a.created_by_id);
    if (!owner || seen.has(owner)) continue;
    seen.add(owner);
    entries.push(accountEntry(a, owner, { engineBusy, engineSessionId, inFlight, liveTestingLabel, now, requestName }));
  }

  // ── Approved with no session anywhere ────────────────────────────────────
  for (const r of input.requests || []) {
    const owner = str(r.user_id);
    if (!owner || seen.has(owner)) continue;
    const mine = accountsOf.get(owner) || [];
    // A member who holds a session on any account is not stuck.
    if (r.fx_session_id || mine.some((a: any) => a.fx_session_id)) continue;
    seen.add(owner);
    if (mine.length) {
      // An account already exists: renew through it, so no second account is
      // ever created for the same member.
      entries.push(accountEntry(mine[0], owner, { engineBusy, engineSessionId, inFlight, liveTestingLabel, now, requestName }));
    } else {
      entries.push(requestEntry(r, owner, { engineBusy, inFlight, now }));
    }
  }

  // Members who already had a working account come first (they have a stored
  // session to reopen and are the likeliest to connect); then never-linked
  // sign-ups, longest stuck first.
  entries.sort((a, b) => (a.kind === 'account' ? 0 : 1) - (b.kind === 'account' ? 0 : 1) || b.stuck_ms - a.stuck_ms);

  const processable = entries.filter((e) => !e.skip_reason);
  return {
    rows: entries.map(({ record, ...rest }) => rest),
    jobs: entries,
    counts: {
      candidates: entries.length,
      processable: processable.length,
      skipped: entries.length - processable.length,
      needs_details: entries.filter((e) => e.skip_reason === NEEDS_DETAILS).length,
    },
  };
}

function accountEntry(
  account: any,
  owner: string,
  ctx: {
    engineBusy: boolean;
    engineSessionId: string;
    inFlight: Set<string>;
    liveTestingLabel: string;
    now: number;
    requestName: Map<string, string>;
  },
): RepairJob {
  // The account's OWN label decides the LIVE TESTING rule; the member's name is
  // only ever what the owner reads.
  const accountLabel = str(account.label);
  const name = ctx.requestName.get(owner) || accountLabel || 'MT5 account';
  const sessionError = scrub(account.session_error);
  const hasPassword = Boolean(account.mt5_password);
  const since = stampMs(account.session_synced_at, account.updated_date, account.created_date);

  let skip: string | null = null;
  if (ctx.engineBusy) skip = 'The engine holds an open pair';
  else if (accountLabel === ctx.liveTestingLabel) skip = 'LIVE TESTING account';
  else if (ctx.engineSessionId && str(account.fx_session_id) === ctx.engineSessionId) skip = 'The engine account';
  else if (ctx.inFlight.has(owner)) skip = 'An order is in flight';
  else if (credentialsRefused(sessionError)) skip = 'The credentials were refused';
  else if (!hasPassword) skip = NEEDS_DETAILS;

  return {
    owner,
    kind: 'account',
    name,
    stuck_ms: since ? Math.max(0, ctx.now - since) : 0,
    last_error: sessionError,
    has_password: hasPassword,
    action: skip ? 'Nothing — this account is not touched' : 'Reopen the stored session',
    skip_reason: skip,
    record: account,
  };
}

function requestEntry(
  request: any,
  owner: string,
  ctx: { engineBusy: boolean; inFlight: Set<string>; now: number },
): RepairJob {
  const name = str(request.name) || 'Access request';
  const sessionError = scrub(request.session_error);
  const hasPassword = Boolean(request.mt5_password);
  const since = stampMs(request.reviewed_at, request.submitted_at, request.updated_date);

  let skip: string | null = null;
  if (ctx.engineBusy) skip = 'The engine holds an open pair';
  else if (ctx.inFlight.has(owner)) skip = 'An order is in flight';
  else if (credentialsRefused(sessionError)) skip = 'The credentials were refused';
  else if (!hasPassword) skip = NEEDS_DETAILS;

  return {
    owner,
    kind: 'request',
    name,
    stuck_ms: since ? Math.max(0, ctx.now - since) : 0,
    last_error: sessionError,
    has_password: hasPassword,
    action: skip ? 'Nothing — this member is not touched' : 'Link the account and open its session',
    skip_reason: skip,
    record: request,
  };
}