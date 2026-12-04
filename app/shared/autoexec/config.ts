// ── Auto execution: every constant, in ONE place ─────────────────────────────
//
// A separate, additive feature. It reads signals and trades exactly one MT5
// account — the owner's dedicated auto-execution account. It is not connected
// to the one-swipe copier, the master/client linking or any member account,
// and nothing here writes to those.
//
// The account's login, password and server live ONLY in app secrets. They are
// never put in an entity, a log line, a response or the browser.

import { OWNER_USER_ID } from '../signals/access.ts';

export { OWNER_USER_ID };

// The fixed size of each order. Not editable anywhere in the UI.
export const LOT_SIZE = 0.01;

// Settings the stored row may override; these are the defaults.
export const DEFAULT_MAX_SIGNAL_AGE_MIN = 30;
export const DEFAULT_MAX_SPREAD_PCT = 20;

export const SETTING_KEY = 'autoexec';
// Bound on how much work one run does, so a run always ends well inside the
// function ceiling. It is a ceiling on ONE pass, never a cap on the day: every
// signal that arrives is placed, and the next pass takes the rest of a burst.
export const MAX_SIGNALS_PER_RUN = 40;
// A run holds the lock for at most this long; a crashed run can never block
// the next one.
export const RUN_LOCK_MS = 90 * 1000;
// The same setup arriving as a second row inside this window never trades.
export const FINGERPRINT_WINDOW_MS = 24 * 3600 * 1000;
export const QUOTE_MAX_AGE_MS = 10 * 1000;
export const SESSION_TRUST_MS = 5 * 60 * 1000;

// ── The warm price ───────────────────────────────────────────────────────────
// The live stream sees a price for its instruments several times a second. A
// pass started by a NEW signal runs in its own invocation and cannot reach that
// stream's memory, so the latest price the stream saw is written to one small
// row. A price this fresh is acted on at once; anything older is ignored and the
// pass reads the price directly, exactly as it always did.
export const QUOTE_WARM_MS = 2 * 1000;
// How often that row is written, so holding a stream costs one small write a
// second rather than one per tick.
export const WARM_WRITE_MS = 1000;
// The account's own figures — balance, equity, free margin, open count — and the
// isolation verdict, kept by the background loop on the dedicated session. A
// signal pass judges the limits on a reading this fresh instead of paying for a
// broker round trip first; anything older is read directly, as before.
export const ACCOUNT_WARM_MS = 20 * 1000;
// How often the loop refreshes those figures.
export const ACCOUNT_WRITE_MS = 5 * 1000;
// The account isolation check is a fact about the ACCOUNT, not about one pass.
// Its answer is kept on the setting row for this long, so a brand-new signal does
// not wait on five list reads (about 1,200 rows) before it can be looked at.
export const GUARD_TTL_MS = 5 * 60 * 1000;

// ── Safety limits (each one is a stored setting the run reads every time) ────
// ── Cadence: entry happens on the live price stream ──────────────────────────
// There is no re-check timer. While a signal waits for its zone the engine
// holds ONE stream connection on the dedicated account's own session and judges
// the zone on every batch it delivers (about every 100 ms). A scheduled
// invocation covers its own five-minute window with that stream, and the next
// scheduled run takes over. Nothing runs at all when the switch is off or no
// signal is waiting.
// Four minutes, not five. The schedule fires every five; a window that ran for
// five and a half minutes was still open when the next tick fired, so that tick
// was skipped and the engine sat with no window — and therefore no sweep and no
// stream — for four or five minutes at a time. A window that ends inside its own
// five-minute slot lets EVERY tick start, so the gap between windows is the few
// seconds it takes the next one to open.
export const PASS_BUDGET_MS = 240 * 1000;
// One connection's own hold before it is renewed.
export const WATCH_CYCLE_MS = 60 * 1000;
// How often the waiting set is re-read, so a new signal joins the subscription
// and one that is done drops out of it.
export const WATCH_SET_REFRESH_MS = 3 * 1000;
// Silence that starts the direct read fallback, the fallback's own spacing, and
// the point at which the owner is told the stream is down. The fallback reads
// every second, so a zone is judged at least once a second even when the
// stream itself has gone quiet — the stream on its own is far faster.
export const STREAM_SILENT_MS = 5 * 1000;
export const STREAM_FALLBACK_POLL_MS = 1000;
export const STREAM_DOWN_ALERT_MS = 60 * 1000;
// The stream does not keep a session alive; a plain read on it does.
export const STREAM_KEEPALIVE_MS = 3 * 60 * 1000;

// ── Own price feed ───────────────────────────────────────────────────────────
// Prices come from the dedicated account's OWN session (its stream, or a direct
// read when the stream is silent), at the background priority, and are never
// written to the shared QuoteCache. At most this many distinct symbols are
// quoted in one pass, so a batch of waiting signals costs a handful of reads a
// minute rather than one per member per signal.
export const MAX_QUOTE_SYMBOLS_PER_PASS = 10;

// ── The pass record and the health alerts (never a trading rule) ─────────────
// Every pass writes one small row: when it ran, what trigger started it, how
// long it took, and whether it finished. A pass longer than PASS_SLOW_MS is
// told to the owner once per ten minutes per trigger; a sweep that has not run
// for PASS_STALE_MS, and a signal that has waited for its zone for
// ZONE_WAIT_ALERT_MS with no usable price, are told once each.
// Nothing in this block decides an entry, a size, a stop, a target or a gate.
export const PASS_SLOW_MS = 10 * 1000;
export const PASS_STALE_MS = 2 * 60 * 1000;
export const ZONE_WAIT_ALERT_MS = 5 * 60 * 1000;

// ── Protection after a fill ──────────────────────────────────────────────────
// A position is never left without its stop. A refused stop or target is
// retried with a rising backoff for this long, then the position is closed.
export const PROTECT_WINDOW_MS = 30 * 1000;
export const PROTECT_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000];
// Closing an unprotected position: attempts inside one pass, spaced by this.
export const CLOSE_RETRY_ATTEMPTS = 4;
export const CLOSE_RETRY_MS = 5000;
// An urgent alert is repeated at most this often while it stands.
export const URGENT_ALERT_REPEAT_MS = 60 * 1000;

// ── Break-even ───────────────────────────────────────────────────────────────
// A stop that the broker refuses because it is "too close to the price" becomes
// valid a second or two later, so the move is retried every 1.5 seconds for a
// full minute — 40 tries — and only then gives up and tells the owner.
export const BREAKEVEN_RETRY_MS = 1500;
export const BREAKEVEN_MAX_ATTEMPTS = 40;
export const BREAKEVEN_BACKOFF_MS = [0, BREAKEVEN_RETRY_MS, BREAKEVEN_RETRY_MS, BREAKEVEN_RETRY_MS, BREAKEVEN_RETRY_MS];

// ── Half-filled pairs ────────────────────────────────────────────────────────
// Order B is retried only after the broker REFUSED it (never after an unknown
// answer), only while the signal is still live and its zone rules pass.
export const B_RETRY_MAX = 3;

// ── Owner alerts ─────────────────────────────────────────────────────────────
// Non-urgent notes share one push per window; an urgent one is never grouped.
export const ALERT_GROUP_MS = 60 * 1000;
export const ALERT_TF = 'AUTOEXEC';
export const ALERT_URL = '/dashboard?section=settings';

// A claim row older than this with nothing at the broker is an interrupted
// pass: it is resolved (recovered or failed) rather than left blocking a signal.
export const CLAIM_STALE_MS = 3 * 60 * 1000;

// ── The catch-up sweep ───────────────────────────────────────────────────────
// The platform's shortest schedule is five minutes, so the sweep cannot be a
// cron: it lives inside the scheduled invocation, which is already open for its
// whole five-minute window. Every SWEEP_INTERVAL it runs one normal pass over
// every signal saved inside the age window that has no engine outcome — so a
// trigger that was dropped, a pass that was busy, a restart or a deploy can
// never leave a signal unseen for long.
//
// Twenty seconds, not sixty: the engine's own reads are a few a pass, the
// background jobs now claim half of what they did (db/background.ts), and a
// signal that a dropped trigger left unread is the one thing this engine must
// never allow. Nothing here changes a trading rule — only how often the same
// pass is asked to look.
export const CATCHUP_INTERVAL_MS = 20 * 1000;
export const IDLE_CHECK_MS = 2000;

// ── The handover ────────────────────────────────────────────────────────────
// The cadence is released this long BEFORE a window closes, while its stream is
// still open. The next scheduled invocation then takes over at once instead of
// being told "another scheduled loop already holds the cadence" and standing
// down — that stand-down is what left holes of four and seven minutes in the
// pass ledger. Timing only: nothing about a trade is decided by it.
export const HANDOVER_MS = 4000;

// The watch reconnects on a short backoff: however many drops in a row, it is
// never more than four seconds with nothing watching price. Timing only.
export const RECONNECT_MAX_MS = 4000;

// Keys and scan bounds
export const WAITING_KEY_PREFIX = 'autoexec:waiting:';
export const LEDGER_SCAN_LIMIT = 500;

// Every timing in one mutable place. Production values are exactly the
// constants above; the proof runs shrink them so 30 seconds of protection
// retries and 20 minutes of break-even backoff can be exercised in a second.
export const TIMING = {
  watchCycleMs: WATCH_CYCLE_MS,
  setRefreshMs: WATCH_SET_REFRESH_MS,
  streamSilentMs: STREAM_SILENT_MS,
  fallbackPollMs: STREAM_FALLBACK_POLL_MS,
  streamDownAlertMs: STREAM_DOWN_ALERT_MS,
  keepaliveMs: STREAM_KEEPALIVE_MS,
  protectWindowMs: PROTECT_WINDOW_MS,
  protectBackoff: [...PROTECT_BACKOFF_MS],
  closeAttempts: CLOSE_RETRY_ATTEMPTS,
  closeSpacingMs: CLOSE_RETRY_MS,
  breakevenMaxAttempts: BREAKEVEN_MAX_ATTEMPTS,
  breakevenRetryMs: BREAKEVEN_RETRY_MS,
  breakevenBackoff: [...BREAKEVEN_BACKOFF_MS],
  bRetryMax: B_RETRY_MAX,
  urgentRepeatMs: URGENT_ALERT_REPEAT_MS,
  alertGroupMs: ALERT_GROUP_MS,
  claimStaleMs: CLAIM_STALE_MS,
  catchupMs: CATCHUP_INTERVAL_MS,
  idleCheckMs: IDLE_CHECK_MS,
  handoverMs: HANDOVER_MS,
  reconnectMaxMs: RECONNECT_MAX_MS,
  passSlowMs: PASS_SLOW_MS,
  passStaleMs: PASS_STALE_MS,
  zoneWaitMs: ZONE_WAIT_ALERT_MS,
};

export const DEFAULT_MAX_OPEN_POSITIONS = 30;
export const DEFAULT_DAILY_LOSS_LIMIT_PCT = 5;
export const DEFAULT_MIN_FREE_MARGIN = 150;
// Break-even buffer, in price points, added past Order B's entry in its own
// favour so a break-even stop is never sitting exactly on the spread.
export const DEFAULT_BREAKEVEN_BUFFER_POINTS = 0;

// The comment stamped on every order this engine sends. It is how a ticket is
// matched back to its signal at the broker, with no stored state to trust:
// 'a' for Order A (TP1) and 'b' for Order B (TP2).
//
// THE RELAY'S OWN BUDGET: a user comment is capped at 16 UTF-16 units, because
// the relay appends '~' and its own recovery token to it. A longer comment is
// refused with "Trade parameters or protocol state are invalid" before the
// order ever reaches the broker — which is exactly why no auto-execution order
// had ever been placed. 'ae' + 12 + the leg letter is 15, and the last 12 hex of
// a signal id are unique, so two signals can never share a comment.
export function commentOf(signalId: string, leg: 'a' | 'b'): string {
  const clean = String(signalId ?? '').replace(/[^a-zA-Z0-9]/g, '');
  return `ae${clean.slice(-12)}${leg}`;
}

export function commentPrefixOf(signalId: string): string {
  const clean = String(signalId ?? '').replace(/[^a-zA-Z0-9]/g, '');
  return `ae${clean.slice(-12)}`;
}

// Which leg a position carries: the letter sits at the end of the comment we
// sent, before the relay's own '~token'. Reading the last character alone would
// read the token instead, so the token is stripped first.
export function legOfComment(comment: any): 'a' | 'b' | null {
  const head = String(comment ?? '').split('~')[0];
  const last = head.slice(-1).toLowerCase();
  return last === 'a' || last === 'b' ? last : null;
}

// ── Price comparison at the broker's own precision ───────────────────────────
// Two prices are "the same" when they differ by less than half of the last
// decimal either of them is written to. 4022 and 4022.0 are the same stop on
// gold; 4022 and 4022.4 are not.
export function priceDigits(...values: any[]): number {
  let digits = 0;
  for (const v of values) {
    const n = Number(v);
    if (!Number.isFinite(n) || n === 0) continue;
    const text = String(n);
    const dot = text.indexOf('.');
    if (dot !== -1) digits = Math.max(digits, Math.min(6, text.length - dot - 1));
  }
  return digits;
}

export function priceTolerance(...values: any[]): number {
  const digits = priceDigits(...values);
  return (10 ** -digits) * 0.51;
}

export function samePrice(expected: any, actual: any): boolean {
  const a = Number(expected);
  const b = Number(actual);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  if (b === 0) return false;
  return Math.abs(a - b) <= priceTolerance(a, b);
}

// Is the position's stop worse than the stop it must carry? A stop that is
// equal or tighter is left exactly where it is: nothing is ever widened.
export function stopIsWorse(actual: any, expected: any, direction: string): boolean {
  const a = Number(actual);
  const e = Number(expected);
  if (!Number.isFinite(e) || e === 0) return false;
  if (!Number.isFinite(a) || a === 0) return true;
  if (samePrice(e, a)) return false;
  const isBuy = String(direction || '').toLowerCase() === 'buy';
  return isBuy ? a < e : a > e;
}

export function waitingKeyFor(signalId: string): string {
  return `${WAITING_KEY_PREFIX}${String(signalId)}`;
}

export const SECRET_NAMES = {
  login: 'AUTOCOPIER_MT5_LOGIN',
  password: 'AUTOCOPIER_MT5_PASSWORD',
  server: 'AUTOCOPIER_MT5_SERVER',
} as const;

// The one gate for this feature. Owner only — not "admin", not "group admin".
// Do not replace this with a general admin check, even if other work makes
// admins equal to the owner. This controls a real-money account.
export function isAutocopierOwner(user: any): boolean {
  return Boolean(user && String(user.id || '') === OWNER_USER_ID);
}