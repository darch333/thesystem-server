// ── Auto execution: a position is never left unprotected ────────────────────
//
// After every fill the broker's own position is read back and checked:
//
//   • the stop loss must EQUAL the signal's stop (at the broker's precision),
//   • the take profit must equal the target that order was sent with.
//
// A missing or wrong value is set; a refusal is retried with a rising backoff
// for up to 30 seconds; if it still will not take, the position is CLOSED. If
// the close also fails the position is reported URGENT and the caller keeps
// retrying on every pass — this module never gives up and never stays silent.
//
// Two rules that keep a real account safe:
//   • a stop that is already equal or TIGHTER than the required one is left
//     exactly where it is — a stop is never widened, so a break-even stop moved
//     earlier can never be pushed back out;
//   • only a ticket this engine recorded, or a position carrying this engine's
//     own order comment, is ever read or changed. A position opened by hand has
//     neither and is never touched.

import { TIMING, samePrice, stopIsWorse } from './config.ts';
import { readPositions, patchPosition, closePosition, positionOf } from './broker.ts';

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface ProtectResult {
  // The position carries the stop and target it must carry.
  ok: boolean;
  // The position is no longer open at the broker (closed by its stop, its
  // target, the owner, or by this engine).
  gone: boolean;
  // It had to be closed because it could not be protected.
  closed: boolean;
  // It could not be protected AND could not be closed: an emergency.
  urgent: boolean;
  note: string;
  attempts: number;
}

// What one position needs done to it, or nothing.
export function whatNeedsFixing(pos: any, wanted: { sl: number | null; tp: number | null; direction: string }) {
  const needSl = wanted.sl != null && Number(wanted.sl) !== 0 && stopIsWorse(pos?.sl, wanted.sl, wanted.direction);
  const needTp = wanted.tp != null && Number(wanted.tp) !== 0 && !samePrice(wanted.tp, pos?.tp);
  return { needSl, needTp };
}

// Close it and keep trying until the broker's own positions no longer hold it.
export async function closeUntilGone(
  sessionId: string,
  ticket: string,
  attempts = TIMING.closeAttempts,
  spacingMs = TIMING.closeSpacingMs,
): Promise<{ closed: boolean; error: string | null; attempts: number }> {
  let last: string | null = null;
  for (let i = 0; i < attempts; i += 1) {
    const res = await closePosition(sessionId, ticket);
    if (!res.ok) last = res.error;
    // A close is only ever confirmed by the broker's own list.
    const after = await readPositions(sessionId);
    if (after && !positionOf(after, ticket)) return { closed: true, error: null, attempts: i + 1 };
    if (i < attempts - 1) await sleep(spacingMs);
  }
  return { closed: false, error: last || 'The broker did not confirm the close.', attempts };
}

// Set the stop and the target, retrying inside the window, and close the
// position if it still will not take them.
export async function protectPosition(opts: {
  sessionId: string;
  ticket: string;
  direction: string;
  sl: number | null;
  tp: number | null;
  label: string;
  deadlineMs?: number;
  positions?: any[] | null;
}): Promise<ProtectResult> {
  const { sessionId, ticket, direction, sl, tp, label } = opts;
  const deadline = Number(opts.deadlineMs) || Date.now() + TIMING.protectWindowMs;
  let attempts = 0;
  let lastError: string | null = null;
  let list = opts.positions ?? (await readPositions(sessionId));

  for (;;) {
    const pos = list ? positionOf(list, ticket) : null;
    if (list && !pos) {
      return { ok: true, gone: true, closed: false, urgent: false, note: `${label} is no longer open at the broker.`, attempts };
    }
    if (!pos) {
      // The list could not be read: never assume it is protected.
      lastError = 'The positions could not be read.';
    } else {
      const need = whatNeedsFixing(pos, { sl, tp, direction });
      if (!need.needSl && !need.needTp) {
        return {
          ok: true,
          gone: false,
          closed: false,
          urgent: false,
          note: attempts ? `${label}: stop and target confirmed after a retry.` : `${label}: stop and target confirmed.`,
          attempts,
        };
      }
      const patch: any = {};
      if (need.needSl) patch.sl = sl;
      if (need.needTp) patch.tp = tp;
      attempts += 1;
      const res = await patchPosition(sessionId, ticket, patch);
      if (!res.ok) lastError = res.error;
    }

    if (Date.now() + 250 > deadline) break;
    const wait = TIMING.protectBackoff[Math.min(attempts, TIMING.protectBackoff.length - 1)];
    if (Date.now() + wait > deadline) break;
    await sleep(wait);
    list = await readPositions(sessionId);
  }

  // The window is spent and the position still does not carry what it must:
  // close it rather than leave money exposed.
  const closed = await closeUntilGone(sessionId, ticket);
  if (closed.closed) {
    return {
      ok: false,
      gone: true,
      closed: true,
      urgent: false,
      note: `${label}: the broker would not take the stop or the target (${lastError || 'no reason given'}), so the position was closed.`,
      attempts,
    };
  }
  return {
    ok: false,
    gone: false,
    closed: false,
    urgent: true,
    note: `${label}: the stop and target could not be set AND the close was refused (${closed.error || lastError || 'no reason given'}). The position is UNPROTECTED.`,
    attempts,
  };
}

// The sweep: every open position on the account that carries this engine's own
// order comment must have its stop at that signal's stop. Anything that does
// not carry the comment is somebody else's and is never looked at.
export function enginePositions(positions: any[]): any[] {
  return (positions || []).filter((p) => String(p?.comment ?? '').startsWith('ae'));
}

export function orderForComment(orders: any[], comment: string): any | null {
  if (!comment) return null;
  return (orders || []).find((o) => String(o?.comment || '') && comment.startsWith(String(o.comment))) || null;
}