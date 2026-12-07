// ── Background work asks first, the engine never does ───────────────────────
//
// Every backend function reads under the SAME app identity, so the chart's
// backfill, the gap healer, the candle repairer and the auto-execution engine
// all draw on ONE per-minute entity allowance. A repair pass that pages through
// market candles can quietly spend it, and the engine's next pass is the one
// that finds nothing left — which is why a signal could sit unread.
//
// So the background jobs claim a share of the minute before they start digging,
// and stand down (returning `skipped`) when the minute is already spoken for.
// The share deliberately leaves room: the engine and the portal are never made
// to queue behind a repair.
//
//   ONE unit ≈ two entity reads. THIRTY units a minute is the most the
//   background jobs may take between them — about half of what they used to —
//   so the engine's sweeps and the signals desk have the larger share of the
//   per-minute allowance. A repair that cannot get its units stands down and
//   comes back next minute; it never eats the engine's.
//
// The count lives in one RuntimeCache row, so it is shared by every worker and
// every job — a refusal is honest across invocations, not per process.

const KEY = 'bg:units';
const WINDOW_MS = 60_000;
// 30 on Base44, whose database allows ~70 reads a minute. Our own server has no such limit: BACKGROUND_UNITS_PER_MINUTE raises it.
const UNITS_PER_MINUTE = Math.max(1, Math.floor(Number(process.env.BACKGROUND_UNITS_PER_MINUTE) || 30));

interface Window {
  window_start_ms: number;
  spent: number;
}

export interface JobClaim {
  ok: boolean;
  granted: number;
  spent: number;
  cap: number;
}

const rowsOf = (page: any): any[] => (Array.isArray(page) ? page : page?.items || []);

async function readWindow(svc: any, now: number): Promise<Window> {
  let row: any = null;
  try {
    row = rowsOf(await svc.entities.RuntimeCache.filter({ key: KEY }, { limit: 1 }))[0] || null;
  } catch {
    row = null;
  }
  let held: Window = { window_start_ms: now, spent: 0 };
  if (row?.payload) {
    try {
      const parsed = JSON.parse(String(row.payload));
      if (Number.isFinite(Number(parsed?.window_start_ms))) held = parsed;
    } catch {
      /* a malformed row is simply a fresh minute */
    }
  }
  // A minute that has run out starts again.
  if (now - Number(held.window_start_ms) >= WINDOW_MS) return { window_start_ms: now, spent: 0 };
  return held;
}

// How many units this pass may spend. `ok: false` — with `granted: 0` — means the
// minute's background share is already used up and this pass should stand down
// rather than spend the engine's.
export async function claimJobUnits(svc: any, want: number): Promise<JobClaim> {
  const ask = Math.max(1, Math.floor(Number(want) || 1));
  const now = Date.now();
  const held = await readWindow(svc, now);
  const remaining = Math.max(0, UNITS_PER_MINUTE - Number(held.spent || 0));
  const granted = Math.min(ask, remaining);
  if (granted <= 0) {
    return { ok: false, granted: 0, spent: Number(held.spent || 0), cap: UNITS_PER_MINUTE };
  }
  const next: Window = { window_start_ms: held.window_start_ms, spent: Number(held.spent || 0) + granted };
  // One batched write, and only when something was actually granted: a refusal
  // costs a single read and nothing else.
  await svc.entities.RuntimeCache
    .upsert([{ key: KEY, payload: JSON.stringify(next), saved_at: new Date().toISOString() }], { key: 'key' })
    .catch(() => null);
  return { ok: true, granted, spent: next.spent, cap: UNITS_PER_MINUTE };
}

// The one answer a stood-down pass gives, so a workflow run reads as a healthy
// no-op rather than a failure.
export const stoodDown = (job: string, claim: JobClaim) => ({
  ok: true,
  skipped: 'engine_reserve',
  job,
  background_units: { granted: claim.granted, spent: claim.spent, cap: claim.cap },
});