// ── The session a history read may use ──────────────────────────────────────
//
// A stored session id goes stale: FXRelayer drops a session after roughly ten
// minutes of silence, and a reopen issued anywhere else replaces the id a record
// holds. A read that used the recorded id blindly answered 404, and the client
// was written off as unreadable. This file is the fix, and it is the only place
// a read decides which session it uses.
//
// The rules, in order. Nothing here ever closes, supersedes or resets a session:
//
//   1. Every stored id for the login — the linked account's first, then the
//      approved MT access requests' — is probed. The FIRST id that answers 200
//      is the one used. If it was not the linked account's id, it is adopted
//      onto the linked account record, so one login keeps one id.
//   2. Only when no stored id answers is the existing renewal path asked to
//      reopen (ensureFxSession — it decrypts the stored password and reopens on
//      the pinned proxy). That path adopts a live session before it ever closes
//      anything, so no live session is lost.
//   3. A 422 (a binding the relay will not clear), a 401/403, a throttle (429) or
//      a gateway answer (500/502/503/504/timeout) renews NOTHING. The read is
//      reported "temporarily unavailable" and the next pass retries it — it is
//      never shown as the account failing and never scored as zero.
//   4. The auto-execution engine's own session is never probed for renewal or
//      reopened, and no renewal runs while the engine holds an open pair. An
//      account with a swipe order still in flight is not renewed either.

import { secrets } from 'base44:runtime';
import { fxGet } from '../fxrelayer/urls.ts';
import { ensureFxSession } from '../fxrelayer/ensureSession.ts';

// A probed id is trusted for a minute, so resolving before every page of one
// client's walk costs a single probe rather than one per page.
const PROBE_TTL_MS = 60 * 1000;

export const counts = {
  probes: 0,
  adopts: 0,
  reopens: 0,
  cleared: 0,
  relay: 0,
};

export function resetCounts() {
  counts.probes = 0;
  counts.adopts = 0;
  counts.reopens = 0;
  counts.cleared = 0;
  counts.relay = 0;
  live.clear();
}

export const snapshotCounts = () => ({ ...counts });

const str = (v: any) => (v === null || v === undefined ? '' : String(v));
const rowsOf = (p: any): any[] => (Array.isArray(p) ? p : p?.items || []);
const live = new Map<string, { at: number; id: string }>();

export function forgetSession(userId: string) {
  live.delete(str(userId));
}

export type ProbeState = 'live' | 'dead' | 'busy';

// Only a 404 says the session is gone. Everything else is a no-answer: the id
// may still be perfectly alive, so nothing is renewed on it.
async function probeSession(id: string): Promise<{ state: ProbeState; status: number }> {
  counts.relay += 1;
  counts.probes += 1;
  try {
    const res = await fxGet(`/sessions/${encodeURIComponent(id)}/account`, {
      headers: { Authorization: `Bearer ${secrets.get('FXRELAYER_API_KEY')}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(12000),
    });
    if (res.ok) return { state: 'live', status: res.status };
    if (res.status === 404) return { state: 'dead', status: 404 };
    return { state: 'busy', status: res.status };
  } catch {
    return { state: 'busy', status: 0 };
  }
}

const UNAVAILABLE = 'The account is temporarily unavailable — the broker is not answering for it. Retrying on a schedule.';

// The reason a person reads, from a relay status alone. One place, so the read
// path and its proof can never disagree about what an answer means.
export function reasonForStatus(status: number): string {
  if (status === 502 || status === 504) return 'The broker is not answering right now (502). Retrying on a schedule.';
  if (status === 429) return 'The broker is rate limiting reads. Retrying on a schedule.';
  // 422: the relay is holding a session for this login that it will not clear.
  // It is left alone — never forced — and the next pass tries again.
  if (status === 422) return 'The broker is holding this account\'s session (422). Leaving it alone and retrying on a schedule.';
  if (status === 423) return 'A session is already being restored for this account. Retrying shortly.';
  if (status === 404) return 'The session could not be renewed for this account yet. Retrying on a schedule.';
  if (status === 401 || status === 403) return 'The broker refused the read for this account.';
  return 'The account could not be read. Retrying on a schedule.';
}

export interface ReadSessionArgs {
  userId: string;
  /** { sessionId, ids, account, currency } as sessionsFor already read it. */
  session: any;
  /** The auto-execution engine's own session — never touched. */
  engineSessionId?: string;
  /** How many engine pairs are open right now: renewals stand down while any is. */
  engineOpen?: number;
  /** Re-probe even inside the trust window (used after a 404 mid-walk). */
  force?: boolean;
}

export interface ReadSessionResult {
  ok: boolean;
  sessionId?: string;
  how?: 'kept' | 'adopted' | 'renewed';
  status?: number;
  retry?: 'temporarily_unavailable' | 'engine' | 'engine_open' | 'order_in_flight' | 'no_account' | 'no_password';
  error?: string;
}

// The linked account record when there is one, otherwise the request itself.
function recordOf(session: any) {
  const row = session?.account || null;
  if (!row?.id) return null;
  const isRequest = !row.owner_user_id;
  return { row, store: isRequest ? 'MTAccessRequest' : 'FxAccount', isRequest };
}

// Writes one id onto the linked account and clears any different id from the
// login's MT access request. No relay call, no close.
async function settleId(base44: any, svc: any, session: any, id: string) {
  const record = recordOf(session);
  if (!record) return;
  const store = record.store === 'FxAccount' ? svc.entities.FxAccount : svc.entities.MTAccessRequest;
  const patch: any = {
    fx_session_id: id,
    session_verified_at: new Date().toISOString(),
    probe_fails: 0,
    session_error: null,
  };
  if (!record.isRequest) patch.status = 'connected';
  await store.update(record.row.id, patch).catch(() => null);
  if (record.isRequest) return;
  const requests = rowsOf(
    await svc.entities.MTAccessRequest
      .filter({ user_id: str(record.row.owner_user_id), status: 'approved' }, { limit: 5 })
      .catch(() => ({ items: [] })),
  );
  for (const r of requests) {
    if (!r?.fx_session_id || str(r.fx_session_id) === id) continue;
    await svc.entities.MTAccessRequest.update(r.id, { fx_session_id: null }).catch(() => null);
    counts.cleared += 1;
  }
}

// Is this login already linked on a member's own account record? When it is,
// the linked account is the single source of the session id — nothing writes a
// second id onto the MT access request.
export async function hasLinkedAccount(svc: any, userId: string, login: string): Promise<boolean> {
  const uid = str(userId);
  const wanted = str(login).replace(/\s/g, '');
  if (!uid || !wanted) return false;
  const page = rowsOf(
    await svc.entities.FxAccount
      .filter({ owner_user_id: uid }, { limit: 10 })
      .catch(() => ({ items: [] })),
  );
  return page.some((a: any) => str(a?.mt5_login).replace(/\s/g, '') === wanted);
}

async function hasOrderInFlight(svc: any, userId: string): Promise<boolean> {
  const page = rowsOf(
    await svc.entities.AutoCopyOrder
      .filter(
        { owner_user_id: str(userId), status: { $in: ['queued', 'sent'] }, closed_at: { $exists: false } },
        { limit: 1 },
      )
      .catch(() => ({ items: [] })),
  );
  return page.length > 0;
}

/**
 * The session a read may use. Resolved before every page of a walk: a stored id
 * that has gone stale is renewed, or the login's other live id adopted, instead
 * of the read failing. Renewal never closes anything.
 */
export async function sessionForRead(
  base44: any,
  svc: any,
  args: ReadSessionArgs,
  deps: { probe?: (id: string) => Promise<{ state: ProbeState; status: number }>; renew?: typeof ensureFxSession } = {},
): Promise<ReadSessionResult> {
  const probe = deps.probe || probeSession;
  const renew = deps.renew || ensureFxSession;
  const userId = str(args.userId);
  const engineId = str(args.engineSessionId);
  const ids: string[] = [];
  for (const id of [...(args.session?.ids || []), args.session?.sessionId]) {
    if (id && !ids.includes(str(id))) ids.push(str(id));
  }
  if (!ids.length) return { ok: false, retry: 'no_account', status: 0 };

  // The engine's own session is never a read's to touch.
  if (engineId && ids.includes(engineId)) {
    return { ok: false, retry: 'engine', status: 0, error: 'The auto-execution account has its own session.' };
  }

  const cached = live.get(userId);
  if (!args.force && cached && Date.now() - cached.at < PROBE_TTL_MS && ids.includes(cached.id)) {
    return { ok: true, sessionId: cached.id, how: 'kept' };
  }

  // 1. Adopt whichever stored id is live — closes nothing.
  for (const id of ids) {
    const p = await probe(id);
    if (p.state === 'live') {
      const adopted = str(args.session?.sessionId) !== id;
      if (adopted) {
        counts.adopts += 1;
        await settleId(base44, svc, args.session, id);
      }
      live.set(userId, { at: Date.now(), id });
      return { ok: true, sessionId: id, how: adopted ? 'adopted' : 'kept' };
    }
    // Nothing is renewed while the relay is not answering for this login.
    if (p.state === 'busy') {
      return { ok: false, retry: 'temporarily_unavailable', status: p.status, error: UNAVAILABLE };
    }
  }

  // 2. No stored id is live — only now may the existing renewal path reopen.
  if (Number(args.engineOpen) > 0) {
    return { ok: false, retry: 'engine_open', status: 0, error: 'The engine has an open pair — no renewal while it does.' };
  }
  if (await hasOrderInFlight(svc, userId)) {
    return { ok: false, retry: 'order_in_flight', status: 0, error: 'An Autocopier order is in flight for this account.' };
  }
  const record = recordOf(args.session);
  if (!record) return { ok: false, retry: 'no_account', status: 0 };
  // No stored password means opening one is impossible and must never be tried.
  if (!record.row.mt5_password) return { ok: false, retry: 'no_password', status: 0 };

  counts.relay += 1;
  const store = record.store === 'FxAccount' ? svc.entities.FxAccount : svc.entities.MTAccessRequest;
  const ensured = await renew(base44, record.row, store, { forceProbe: true }).catch((error: any) => ({
    ok: false,
    status: Number(error?.status) || 0,
    error: str(error?.message),
  }));
  if (!ensured?.ok) {
    const status = Number(ensured?.status) || 0;
    return {
      ok: false,
      retry: 'temporarily_unavailable',
      status,
      error: ensured?.blocked
        ? 'The broker is holding this account\'s session (422). Leaving it alone and retrying on a schedule.'
        : UNAVAILABLE,
    };
  }
  counts.reopens += 1;
  live.set(userId, { at: Date.now(), id: str(ensured.sessionId) });
  if (str(record.row.fx_session_id) !== str(ensured.sessionId)) {
    await settleId(base44, svc, args.session, str(ensured.sessionId));
  }
  return { ok: true, sessionId: str(ensured.sessionId), how: 'renewed' };
}

// ── One id per login, healed from what is already stored ────────────────────
//
// For a login whose linked account and MT access request each hold a different
// id: the id that answers a probe is adopted onto the linked account and the
// other is cleared from the request's field only. No relay session is closed.
export async function healDuplicateIds(
  base44: any,
  svc: any,
  userIds?: string[],
  deps: { probe?: (id: string) => Promise<{ state: ProbeState; status: number }> } = {},
) {
  const probe = deps.probe || probeSession;
  const accounts = rowsOf(await svc.entities.FxAccount.filter({}, { limit: 500 }).catch(() => ({ items: [] })));
  const requests = rowsOf(
    await svc.entities.MTAccessRequest.filter({ status: 'approved' }, { limit: 500 }).catch(() => ({ items: [] })),
  );
  const reqByUser: Record<string, any[]> = {};
  for (const r of requests) {
    const k = str(r.user_id);
    if (k && r.fx_session_id) (reqByUser[k] ||= []).push(r);
  }
  const wanted = userIds && userIds.length ? new Set(userIds.map(str)) : null;
  const healed: any[] = [];
  const unanswered: any[] = [];
  for (const account of accounts) {
    const uid = str(account.owner_user_id);
    if (!uid || (wanted && !wanted.has(uid))) continue;
    const request = (reqByUser[uid] || [])[0] || null;
    if (!request) continue;
    const aId = str(account.fx_session_id);
    const rId = str(request.fx_session_id);
    const before = { account: aId.slice(-4) || null, request: rId.slice(-4) || null };
    if (aId && rId && aId === rId) {
      // Same id on both records: clear the duplicate from the request anyway, so
      // the linked account stays the single source.
      await svc.entities.MTAccessRequest.update(request.id, { fx_session_id: null }).catch(() => null);
      counts.cleared += 1;
      healed.push({ user_id: uid, name: account.label || '', outcome: 'duplicate_cleared', before, after: { account: aId.slice(-4), request: null }, opened: false });
      continue;
    }
    // Which of the two answers? Adopt that one; clear the other.
    // The linked account's id is preferred when both answer, since it is the
    // single source of truth.
    const order = [aId, rId].filter(Boolean);
    let chosen = '';
    for (const id of order) {
      const p = await probe(id);
      if (p.state === 'live') {
        chosen = id;
        break;
      }
      if (p.state === 'busy') {
        unanswered.push({ user_id: uid, id: id.slice(-4), status: p.status });
        break;
      }
    }
    if (!chosen) {
      if (!unanswered.some((u) => u.user_id === uid)) unanswered.push({ user_id: uid, id: null, status: 404 });
      continue;
    }
    await settleId(base44, svc, { account, ids: [aId, rId] }, chosen);
    healed.push({
      user_id: uid,
      name: account.label || '',
      outcome: chosen === aId ? 'kept_account_id' : 'adopted_request_id',
      before,
      after: { account: chosen.slice(-4), request: null },
      opened: false,
    });
  }
  return { healed, unanswered, counts: snapshotCounts() };
}