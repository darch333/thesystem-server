// ── Auto execution: starting the guard the moment a pair is opened ──────────
//
// The guard's own workflow fires every five minutes. That is fine while nothing
// is open — there is nothing to close and no figure to act on — but the moment a
// pair is placed, five minutes is a long time to be uncovered by the -5% stop.
//
// So a pass that has just placed a pair starts the guard at once, through the
// guard's own entry point and nothing else: the same function, the same code,
// the same lease. The call is NOT awaited — the guard holds a window of its own
// and waiting here would hold this pass open for minutes — and a failure of any
// kind is swallowed: the five-minute run picks the pair up regardless, and this
// must never be able to touch the pass that just traded.

export const GUARD_FUNCTION = 'autoExecGuard';

// True when the call was issued. Nothing here waits, reports or retries.
export function kickGuard(base44: any, why: string): boolean {
  const invoke = base44?.functions?.invoke;
  if (typeof invoke !== 'function') return false; // a simulated client: no path to call
  try {
    const p = invoke.call(base44.functions, GUARD_FUNCTION, { kick: why });
    if (p && typeof p.catch === 'function') p.catch(() => null);
    return true;
  } catch {
    return false;
  }
}