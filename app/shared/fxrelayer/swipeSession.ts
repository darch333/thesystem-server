// ── The swipe's own session, decided BEFORE the order is sent ───────────────
//
// A member's stored session id goes stale: FXRelayer drops a session after a
// short silence, and a reopen anywhere else replaces the id a record holds. The
// swipe used to send straight to that stored id, so a dead one came back as
// "Broker refused the order request (404)" in about 700ms — 291 of 300 refused
// gold swipes over a week, across 26 members.
//
// This file decides ONE thing: may this swipe be sent, and on which session.
// It opens nothing itself. The resolver it is handed is the app's EXISTING
// readSession walk (probe the stored ids, adopt the one that answers, else renew
// through ensureFxSession on the pinned proxy), and it is called at most once
// per swipe. There is no loop and no retry here — a swipe that cannot be sent is
// refused, not queued.
//
// It deliberately imports nothing: the proof runs it in plain Node, and the
// order function supplies the real resolver.

export const RECONNECTING_MESSAGE = 'Your account is reconnecting — try again in a few seconds.';

// A session verified inside this window is used exactly as it is today: no
// extra call of any kind ahead of the order.
export const FRESH_MS = 60 * 1000;

export type SwipeResolution = {
  ok: boolean;
  sessionId?: string;
  how?: string;
  retry?: string;
  status?: number;
  error?: string;
};

export type SwipeOutcome =
  | { action: 'send'; sessionId: string; how: string; preflight_ms: number }
  | { action: 'refuse'; message: string; reason: string; status: number; preflight_ms: number };

// The resolver's refusals that mean "not ours to touch": the engine's own
// account, an open engine pair, or an Autocopier order in flight. For these the
// swipe keeps EXACTLY the behaviour it has today — the stored session is used
// and the order is sent, because renewing around them is not this path's to do.
const UNTOUCHED = new Set(['engine', 'engine_open', 'order_in_flight']);

export async function resolveSwipeSession(args: {
  sessionId: string;
  /** When this session was last verified (ms). Inside FRESH_MS nothing extra runs. */
  freshAt?: number | null;
  now?: number;
  clock?: () => number;
  resolve: (sessionId: string) => Promise<SwipeResolution>;
}): Promise<SwipeOutcome> {
  const clock = args.clock || Date.now;
  const now = args.now ?? clock();

  // 1. Verified within the last minute: nothing extra, send as now.
  if (args.freshAt && now - args.freshAt < FRESH_MS) {
    return { action: 'send', sessionId: args.sessionId, how: 'cached', preflight_ms: 0 };
  }

  // 2. One pass of the existing resolver — never more than one.
  const started = clock();
  const res = await args.resolve(args.sessionId);
  const preflight_ms = Math.max(0, clock() - started);

  if (res && res.ok && res.sessionId) {
    // kept (the stored id answered), adopted (another stored id answered) or
    // renewed (the existing renewal path reopened it). The order goes on THAT id.
    return { action: 'send', sessionId: res.sessionId, how: res.how || 'kept', preflight_ms };
  }

  if (res && res.retry && UNTOUCHED.has(res.retry)) {
    return { action: 'send', sessionId: args.sessionId, how: 'skipped:' + res.retry, preflight_ms };
  }

  // 3. No live session and none may be opened — including on 502, 504, a
  // throttle, a 422 binding or any unknown outcome. No order is sent, nothing is
  // retried, and the member is told plainly what to do.
  return {
    action: 'refuse',
    message: RECONNECTING_MESSAGE,
    reason: (res && res.retry) || 'unavailable',
    status: 503,
    preflight_ms,
  };
}

// ── What a refused order reply actually said ────────────────────────────────
// The broker's HTTP status, its error code and the first 300 characters of its
// own body are kept on the speed record for that attempt, so a 404 can finally
// be read instead of inferred. Nothing here can carry a credential: the only
// text it ever sees is the reply to the order call.
export type BrokerRefusal = {
  http: number;
  code: string | null;
  body: string;
  dead_session: boolean;
  message: string;
};

export function readBrokerRefusal(args: {
  status: number;
  raw?: string | null;
  data?: any;
  retcode?: string | null;
}): BrokerRefusal {
  const raw = typeof args.raw === 'string' ? args.raw : '';
  const data = args.data ?? null;
  const code = String(data?.error?.code ?? data?.error_code ?? data?.code ?? args.retcode ?? '') || null;
  const text = String(data?.error?.message ?? data?.message ?? '');
  // A 404 on the order POST is a session the relay does not recognise — never a
  // sentence about the order itself.
  const dead_session = Number(args.status) === 404;
  return {
    http: Number(args.status) || 0,
    code,
    body: raw.slice(0, 300),
    dead_session,
    message: dead_session
      ? RECONNECTING_MESSAGE
      : text || `The order could not be sent to the broker (${args.status})`,
  };
}

// ── A repeat settle is not a protection failure ─────────────────────────────
// The desk settles one fill more than once: a lost reply is retried, a record
// write it reported as failed is retried, and a trade with no ticket yet is
// re-checked 15 seconds later. A repeat has no fresh fill to confirm, so the old
// rule wrote "the fill did not carry the requested stop / target" for a position
// that had been protected all along — 88 rows over 60 tickets, 54 of which
// already had a clean row.
//
// The first settle is judged exactly as before. Only a repeat of a ticket that
// is ALREADY confirmed stops writing a failure row.
export function shouldWriteSettleRow(args: { confirmed: boolean; alreadyConfirmed: boolean }): boolean {
  return !(args.alreadyConfirmed && !args.confirmed);
}