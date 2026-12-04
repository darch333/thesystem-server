// ── Auto execution: the dedicated account only ──────────────────────────────
//
// Everything that touches the auto-execution account lives here: refusing to
// run if that login is used anywhere else, opening its OWN session, reading the
// account and its positions, reading a price on that same session, sending one
// leg of an order, moving a stop, and closing a position this engine opened.
//
// Nothing in this file reuses, reopens or rebinds another account's session,
// and nothing here reads a member's data. The login, password and server are
// decrypted on the server and never leave it: no response, no entity, no log
// line ever carries them.
//
// Prices come from this account's OWN session — never a member's session, and
// never through the shared QuoteCache. Every read goes through
// fxSessionFetch at its DEFAULT (background) priority, so this engine can never
// take read budget from a member's chart, prices or scanner.
//
// `__setRelayForTests` is the only test seam: every broker call goes through
// one function, so a simulated broker can answer instead of FXRelayer. It is
// never called by app code.

import { FX_BASE } from '../fxrelayer/urls.ts';
import { createFxSession } from '../fxrelayer/session.ts';
import { fxSessionFetch, FxError } from '../fxrelayer/fxFetch.ts';
import { resolveCredentials } from './account.ts';
import { positionOf, positionsWithPrefix } from './match.ts';

export { positionOf, positionsWithPrefix };

const digits = (v: any) => String(v ?? '').replace(/[^0-9]/g, '');
const num = (v: any): number | null => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const apiKey = () => process.env.FXRELAYER_API_KEY;

// ── The one seam ────────────────────────────────────────────────────────────
// Tests replace this with a simulated broker. App code never touches it.
type RelayFn = (path: string, init: { sessionId: string; method: string; body?: string }) => Promise<{ status: number; data: any }>;
let relayOverride: RelayFn | null = null;
export function __setRelayForTests(fn: RelayFn | null) {
  relayOverride = fn;
}

// A GET on the session. Returns the parsed payload; throws FxError on a status.
async function readRelay(
  sessionId: string,
  path: string,
  opts: { retries?: number; timeoutMs?: number } = {},
): Promise<any> {
  if (relayOverride) {
    const res = await relayOverride(path, { sessionId, method: 'GET' });
    if (!res || res.status >= 400) {
      throw new FxError(Number(res?.status) || 502, null, `Simulated broker read failed (${Number(res?.status) || 502})`);
    }
    return res.data;
  }
  return fxSessionFetch(sessionId, path, { retries: opts.retries ?? 1, timeoutMs: opts.timeoutMs ?? 15000 });
}

// Anything that changes the account. Returns the status and the payload; it
// never throws, so a caller always decides what an unanswered change means.
async function writeRelay(
  sessionId: string,
  path: string,
  method: 'POST' | 'PATCH' | 'DELETE',
  body: any,
  intentId: string,
): Promise<{ ok: boolean; status: number; data: any; network: boolean }> {
  if (relayOverride) {
    const res = await relayOverride(path, { sessionId, method, body: JSON.stringify(body ?? {}) });
    return { ok: Number(res?.status) < 400, status: Number(res?.status) || 502, data: res?.data ?? null, network: false };
  }
  const key = apiKey();
  if (!key) return { ok: false, status: 0, data: { error: { message: 'FXRELAYER_API_KEY is not configured.' } }, network: false };
  try {
    const res = await fetch(`${FX_BASE}/sessions/${encodeURIComponent(sessionId)}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'Idempotency-Key': intentId,
      },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(30000),
    });
    const data = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, data, network: false };
  } catch {
    return { ok: false, status: 0, data: null, network: true };
  }
}

// ── The account check ───────────────────────────────────────────────────────
// The auto-execution login must not be one already stored anywhere in the app.
let guardCache: { at: number; want: string; result: { ok: boolean; error: string | null } } | null = null;
const GUARD_TTL_MS = 5 * 60 * 1000;

export async function accountGuard(
  svc: any,
  login: string,
): Promise<{ ok: boolean; error: string | null }> {
  const want = digits(login);
  if (!want) {
    return { ok: false, error: 'The stored login is not a number — auto execution is refused.' };
  }
  if (guardCache && guardCache.want === want && Date.now() - guardCache.at < GUARD_TTL_MS) {
    return guardCache.result;
  }
  const page = async (entity: string, limit: number): Promise<any[]> => {
    try {
      const res = await svc.entities[entity].filter({}, { limit });
      return res?.items ?? res ?? [];
    } catch {
      return [];
    }
  };
  const [requests, fxAccounts, copyAccounts, brokerAccounts, challenges] = await Promise.all([
    page('MTAccessRequest', 500),
    page('FxAccount', 200),
    page('AutoCopyAccount', 100),
    page('BrokerAccount', 200),
    page('Challenge', 200),
  ]);
  const candidates: Array<{ source: string; login: any }> = [
    ...requests.map((r) => ({ source: 'a member MT5 account', login: r.mt5_login })),
    ...fxAccounts.map((r) => ({ source: 'a linked MT5 account', login: r.mt5_login })),
    ...copyAccounts.map((r) => ({ source: 'the copier setup', login: r.mt5_login })),
    ...brokerAccounts.map((r) => ({ source: 'a broker account on file', login: r.mt5_login })),
    ...challenges.map((r) => ({ source: 'a 10x Challenge account', login: r.mt5_login })),
  ];
  const hit = candidates.find((c) => digits(c.login) && digits(c.login) === want);
  const result = hit
    ? {
        ok: false,
        error: `Refused: this login is already stored for ${hit.source}. Auto execution must run on its own account.`,
      }
    : { ok: true, error: null };
  guardCache = { at: Date.now(), want, result };
  return result;
}

// One cheap read that proves the stored session still answers. Only a 404 means
// the session is gone; any other answer — even a failed read — leaves the stored
// session in place, because closing and re-opening a working session is a
// minutes-long cycle that stalls the pass and can lose a signal.
async function probeSession(sessionId: string): Promise<'live' | 'expired' | 'unknown'> {
  try {
    await readRelay(sessionId, 'account', { retries: 0, timeoutMs: 8000 });
    return 'live';
  } catch (error: any) {
    return error?.status === 404 ? 'expired' : 'unknown';
  }
}

// ── The session ─────────────────────────────────────────────────────────────
// LIVE and DRY RUN both use it — DRY RUN only ever reads through it.
export async function ensureAutoExecSession(
  base44: any,
  store: any,
  setting: any,
): Promise<{ ok: boolean; sessionId?: string; error?: string }> {
  const secrets = await resolveCredentials(store);
  if (!secrets.ok) {
    return { ok: false, error: 'No account details are saved — nothing was sent.' };
  }
  // A stored session that still answers is the session. Trust is proved by the
  // session itself, never by a timer: a five-minute clock made every pass after
  // it perform a full close-and-reopen, which the relay answers slowly and which
  // killed a working session mid-day.
  const stored = setting?.session_id ? String(setting.session_id) : '';
  if (stored) {
    const verdict = await probeSession(stored);
    if (verdict !== 'expired') {
      if (verdict === 'live' && setting?.id) {
        await store.entities.AutoExecSetting
          .update(setting.id, { session_verified_at: new Date().toISOString(), session_error: null })
          .catch(() => {});
      }
      return { ok: true, sessionId: stored };
    }
  }
  try {
    const sessionId = await createFxSession(secrets.server, secrets.login, secrets.password, null, null, base44);
    if (setting?.id) {
      await store.entities.AutoExecSetting.update(setting.id, {
        session_id: sessionId,
        session_opened_at: new Date().toISOString(),
        session_verified_at: new Date().toISOString(),
        session_error: null,
      }).catch(() => {});
    }
    return { ok: true, sessionId };
  } catch (error: any) {
    const message = 'The dedicated account session could not be opened — nothing was sent.';
    if (setting?.id) {
      await store.entities.AutoExecSetting.update(setting.id, {
        session_error: message,
        session_verified_at: null,
      }).catch(() => {});
    }
    console.log(`[autoexec] session open failed: ${String(error?.status || '')} ${String(error?.message || '').slice(0, 120)}`);
    return { ok: false, error: message };
  }
}

// ── Reads ───────────────────────────────────────────────────────────────────

export interface AccountSnapshot {
  balance: number | null;
  equity: number | null;
  margin: number | null;
  free_margin: number | null;
}

// One account read and one positions read per pass — AT THE SAME TIME. They are
// independent reads on the same session, and doing them one after the other put
// a whole broker round trip in front of every entry.
export async function readSnapshot(
  sessionId: string,
): Promise<{ ok: boolean; account: AccountSnapshot | null; positions: any[]; error: string | null }> {
  const shape = (payload: any): AccountSnapshot => {
    const acct = payload?.data || payload || {};
    return {
      balance: num(acct.balance),
      equity: num(acct.equity),
      margin: num(acct.margin),
      free_margin: num(acct.free_margin ?? acct.freeMargin ?? acct.margin_free),
    };
  };
  const [accountOut, positionsOut] = await Promise.all([
    readRelay(sessionId, 'account').then(
      (payload) => shape(payload),
      (error: any) => {
        console.log(`[autoexec] account read failed: ${String(error?.status || '')}`);
        return null;
      },
    ),
    readRelay(sessionId, 'positions').then(
      (payload) => {
        const list = payload?.data?.positions ?? payload?.positions;
        return Array.isArray(list) ? { ok: true, positions: list, error: null } : { ok: false, positions: [], error: 'The broker returned no positions list.' };
      },
      (error: any) => ({
        ok: false,
        positions: [],
        error: error?.status === 404
          ? 'The dedicated session has expired.'
          : 'The account positions could not be read.',
      }),
    ),
  ]);
  return { ok: positionsOut.ok, account: accountOut, positions: positionsOut.positions, error: positionsOut.error };
}

// The keepalive: the stream does not keep a session alive on its own, so the
// watch loop reads this account once every few minutes on the same session. One
// read, no write, no session change — a dropped stream is never a session event.
export async function keepaliveRead(sessionId: string): Promise<boolean> {
  try {
    const payload = await readRelay(sessionId, 'account', { retries: 0, timeoutMs: 10000 });
    const acct = payload?.data || payload || {};
    return Number.isFinite(Number(acct?.balance));
  } catch {
    return false;
  }
}

export async function readPositions(sessionId: string): Promise<any[] | null> {
  try {
    const payload = await readRelay(sessionId, 'positions');
    const list = payload?.data?.positions ?? payload?.positions;
    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  }
}

// The closing deals, read only when a break-even needs to know how Order A
// ended — at most once per pass.
export async function readDeals(sessionId: string): Promise<any[] | null> {
  try {
    const payload = await readRelay(sessionId, 'history');
    const list = payload?.data?.history ?? payload?.data?.deals ?? payload?.history ?? payload?.deals;
    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  }
}

// ── This engine's own price ─────────────────────────────────────────────────
// One read for one instrument, on the auto-execution account's OWN session, at
// the background priority. It never touches the shared quote cache, never uses
// another account's session, and never writes anything.
export async function readQuote(
  sessionId: string,
  brokerSymbol: string,
): Promise<{ bid: number; ask: number } | null> {
  if (!brokerSymbol) return null;
  try {
    const payload = await readRelay(sessionId, `quote/${encodeURIComponent(brokerSymbol)}`, {
      retries: 0,
      timeoutMs: 8000,
    });
    const data = payload?.data ?? payload ?? null;
    const bid = num(data?.bid);
    const ask = num(data?.ask);
    if (bid === null || ask === null || bid <= 0 || ask <= 0) return null;
    return { bid, ask };
  } catch (error: any) {
    console.log(`[autoexec] quote ${brokerSymbol} failed: ${String(error?.status ?? 'error')}`);
    return null;
  }
}

// ── Writes ───────────────────────────────────────────────────────────────────

export interface OrderOutcome {
  // ok       — the broker answered with a ticket.
  // unknown  — 502, 504, a timeout or a dropped connection: the order may or
  //            may not exist. NEVER resent; the caller reconciles against the
  //            broker's positions by the comment.
  // rejected — the broker answered and refused: nothing was placed.
  outcome: 'ok' | 'unknown' | 'rejected';
  ticket: string | null;
  error: string | null;
  status: number | null;
}

// One market order, with the signal key as its comment, its stop loss and its
// take profit sent inside the order itself.
export async function sendOrder(
  sessionId: string,
  leg: {
    symbol: string;
    side: string;
    volume: number;
    sl: number | null;
    tp: number | null;
    intentId: string;
    comment: string;
  },
): Promise<OrderOutcome> {
  const body: any = {
    symbol: leg.symbol,
    side: leg.side,
    volume: leg.volume,
    kind: 'market',
    intent_id: leg.intentId,
    comment: leg.comment,
  };
  if (leg.sl !== null && Number.isFinite(leg.sl) && leg.sl !== 0) body.sl = leg.sl;
  if (leg.tp !== null && Number.isFinite(leg.tp) && leg.tp !== 0) body.tp = leg.tp;

  const res = await writeRelay(sessionId, '/orders', 'POST', body, leg.intentId);
  if (res.network) {
    // A dropped connection or a timeout: the order's fate is unknown.
    return { outcome: 'unknown', ticket: null, error: 'No answer from the broker — the order may or may not exist.', status: null };
  }
  if (!res.ok) {
    const message = res.data?.error?.message || res.data?.error || `The broker rejected the order (${res.status}).`;
    if (res.status >= 500 || res.status === 0) {
      return { outcome: 'unknown', ticket: null, error: String(message), status: res.status };
    }
    return { outcome: 'rejected', ticket: null, error: String(message), status: res.status };
  }
  const result = res.data?.data ?? res.data ?? {};
  return {
    outcome: 'ok',
    ticket: result.ticket ?? result.order_ticket ?? result.position ?? null,
    error: null,
    status: res.status,
  };
}

// A stop or target change on ONE recorded ticket. A 502, 504 or timeout means
// unknown: the caller re-reads the position and only sets it again if it is
// not already at the wanted value.
//
// `intentId` is the caller's own key for THIS change: the break-even move mints
// one, writes it on its row, and reuses it on every retry — so a restart in the
// middle of a move can never apply a second, different move.
export async function patchPosition(
  sessionId: string,
  ticket: string,
  patch: { sl?: number | null; tp?: number | null },
  intentId?: string,
): Promise<{ ok: boolean; unknown: boolean; error: string | null }> {
  const id = intentId ? String(intentId) : crypto.randomUUID();
  const body: any = { intent_id: id };
  if (patch.sl != null) body.sl = patch.sl;
  if (patch.tp != null) body.tp = patch.tp;
  const res = await writeRelay(sessionId, `/positions/${encodeURIComponent(String(ticket))}`, 'PATCH', body, id);
  if (res.network) return { ok: false, unknown: true, error: 'No answer from the broker — the change may or may not have landed.' };
  if (!res.ok) {
    const message = res.data?.error?.message || res.data?.error || `The broker rejected the change (${res.status}).`;
    return { ok: false, unknown: res.status >= 500 || res.status === 0, error: String(message) };
  }
  return { ok: true, unknown: false, error: null };
}

// Closing a position this engine opened — used only when its stop could not be
// confirmed, so a position never sits unprotected.
export async function closePosition(
  sessionId: string,
  ticket: string,
): Promise<{ ok: boolean; error: string | null }> {
  const intentId = crypto.randomUUID();
  const res = await writeRelay(sessionId, `/positions/${encodeURIComponent(String(ticket))}`, 'DELETE', { intent_id: intentId }, intentId);
  if (res.network) return { ok: false, error: 'The close could not be confirmed with the broker.' };
  if (!res.ok) {
    const message = res.data?.error?.message || res.data?.error || `The broker refused the close (${res.status}).`;
    return { ok: false, error: String(message) };
  }
  return { ok: true, error: null };
}

export { FxError };