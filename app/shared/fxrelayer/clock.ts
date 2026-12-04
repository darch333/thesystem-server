// The broker clock, shared by the quote fold and the bars pulls.
//
// FXRelayer (an MT5 bridge) works in broker server time: the bars API's from/to
// window edges and the open_time stamped on every returned bar both run a whole
// number of hours ahead of UTC — +3h under EEST, +2h under EET after the autumn
// switch, and the same back again in spring. NOTHING here may hardcode which of
// those is current: a window built with the wrong hour lands in the future and
// the broker answers it with an empty page and no error at all, which reads
// exactly like "this series has no data".
//
// So the offset is now measured, not assumed:
//
//   • every bars page reports `observed_until` (and `completion_observed_until`)
//     in `observation_time_basis: utc_epoch_seconds` — i.e. the broker's own
//     clock, in true UTC seconds. The offset is that minus our own clock, and
//     it is exact on the first page of the first request in an instance.
//   • quote stamps calibrate it too (a quote read this second must be stamped
//     "now"), and the value is persisted on the QuoteCache rows so a cold
//     instance starts close.
//
// The plausibility band is the whole range a European broker clock can sit in —
// one hour to four hours ahead — so a daylight-saving change is followed
// automatically, and only a genuinely stale or misread stamp is refused.

let calibratedOffsetMs: number | null = null;
// Why the last calibration was refused, for diagnostics.
let lastCalibrationNote: string | null = null;

// The band a real broker clock lives in: +1h (EET in a bad case), +2h (EET),
// +3h (EEST), +4h (never used, but harmless headroom). Outside it the stamp is
// not a clock reading and is refused.
const MIN_OFFSET_MS = 1 * 60 * 60 * 1000;
const MAX_OFFSET_MS = 4 * 60 * 60 * 1000;
const SNAP_MS = 15 * 60 * 1000;

function plausible(offsetMs: number): boolean {
  return Number.isFinite(offsetMs) && offsetMs >= MIN_OFFSET_MS && offsetMs <= MAX_OFFSET_MS;
}

// Snaps to a quarter hour: quote stamps and the broker's own "observed until"
// land a second or two either side of the hour, and a skew read off one stamp
// must not put every bar a few seconds off its grid.
function snap(offsetMs: number): number {
  return Math.round(offsetMs / SNAP_MS) * SNAP_MS;
}

// A quote stamp: the broker's clock read against ours.
export function setBrokerClockOffset(skewMs: number) {
  if (!Number.isFinite(skewMs)) return;
  if (Math.abs(skewMs) < 2 * 60 * 1000 || Math.abs(skewMs) >= 24 * 60 * 60 * 1000) return;
  const rounded = snap(skewMs);
  if (!plausible(rounded)) {
    lastCalibrationNote = `refused quote skew ${(rounded / 3600000).toFixed(2)}h — outside the broker-clock band`;
    console.log(`[clock] ${lastCalibrationNote}`);
    return;
  }
  calibratedOffsetMs = rounded;
  lastCalibrationNote = null;
}

// THE AUTHORITATIVE READING. Every bars page carries the broker's own "now" in
// true UTC seconds (`observed_until`, `completion_observed_until`) while the
// window edges are in `broker_server_seconds`. Subtracting one from the other
// gives the offset exactly — no assumption, no DST table, no season.
export function setBrokerClockOffsetFromPage(page: any, nowTrueSec?: number): number | null {
  const data = page?.data ?? page ?? null;
  if (!data || typeof data !== 'object') return null;
  // Only trust a page that says its observation stamps are UTC epoch seconds.
  const basis = data?.observation_time_basis ?? null;
  if (basis && String(basis) !== 'utc_epoch_seconds') return null;
  const observed = Number(data?.observed_until ?? data?.completion_observed_until);
  if (!Number.isFinite(observed) || observed <= 0) return null;
  const now = Number.isFinite(Number(nowTrueSec)) ? Number(nowTrueSec) : Math.floor(Date.now() / 1000);
  const rounded = snap((observed - now) * 1000);
  if (!plausible(rounded)) {
    lastCalibrationNote = `refused page observation ${(rounded / 3600000).toFixed(2)}h — outside the broker-clock band`;
    console.log(`[clock] ${lastCalibrationNote}`);
    return null;
  }
  if (calibratedOffsetMs !== rounded) {
    console.log(`[clock] calibrated from the broker's own page: ${(rounded / 3600000).toFixed(2)}h ahead of UTC`);
  }
  calibratedOffsetMs = rounded;
  lastCalibrationNote = null;
  return rounded;
}

export function getBrokerClockOffset(): number | null {
  return calibratedOffsetMs;
}

export function getBrokerClockNote(): string | null {
  return lastCalibrationNote;
}

// A cold server instance picks the calibrated offset back up from the quote
// cache, so a shut market's stamp — and every bars window — is corrected on
// the very first read. `rows` may be quote rows already read this cycle,
// saving the extra database read.
// A persisted offset is only a clock reading while it is young. The broker's
// clock steps by an hour twice a year, so a row written before that step is a
// whole hour wrong — and a writer that seeded from it stamped a contiguous block
// of bars one hour early, which is exactly the shifted candles members saw at
// night. A row older than this is not evidence and is ignored.
const SEED_MAX_AGE_MS = 6 * 60 * 60 * 1000;

export async function seedBrokerClockOffset(base44: any, rows?: any[]): Promise<number | null> {
  if (calibratedOffsetMs != null) return calibratedOffsetMs;
  let candidates = rows;
  if (!candidates?.length) {
    try {
      const page = await base44.asServiceRole.entities.QuoteCache.filter(
        {},
        { limit: 5, sort: "-synced_at", fields: ["clock_offset_ms", "synced_at"] },
      );
      candidates = page?.items ?? page ?? [];
    } catch {
      return calibratedOffsetMs; // nothing calibrated yet — the caller's pull stays unconverted
    }
  }
  // A persisted row stamps `synced_at` as an epoch — in seconds or in
  // milliseconds depending on the writer — and an ISO string elsewhere. All
  // three are read here: a stamp this function cannot read is a stamp it calls
  // stale, which left the reader with no measured offset at all and every
  // summer-time copy of a bar served beside the current one.
  const stampMs = (r: any): number => {
    const raw = r?.synced_at;
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n;
    const parsed = Date.parse(String(raw || ''));
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const fresh = (r: any) => {
    const at = stampMs(r);
    return at > 0 && Date.now() - at <= SEED_MAX_AGE_MS;
  };
  const usable = (candidates || []).filter((r: any) => Number.isFinite(Number(r?.clock_offset_ms)) && fresh(r));
  const seeded = usable[0] || (rows?.length ? candidates?.find((r: any) => Number.isFinite(Number(r?.clock_offset_ms))) : null);
  if (seeded) {
    const stored = snap(Number(seeded.clock_offset_ms));
    if (plausible(stored)) calibratedOffsetMs = stored;
    else {
      lastCalibrationNote = `refused stored offset ${(stored / 3600000).toFixed(2)}h — outside the broker-clock band`;
      console.log(`[clock] ${lastCalibrationNote}`);
    }
  }
  return calibratedOffsetMs;
}

// THE OFFSET, CHECKED AGAINST THE BARS THE BROKER JUST SENT.
//
// A page does not always carry an observation stamp, and then the only offset
// in hand is the seeded one — which can be an hour stale across a daylight
// saving step. The broker's own bars settle it: on a series that is trading, the
// newest bar's open must be within a step or two of the broker's "now". If it is
// a whole number of hours behind, the offset is wrong by exactly that much, and
// it is corrected here — before any caller converts a bar with it. A weekend or
// holiday gap is not a clock, so a series that is many hours behind is left
// alone.
export function calibrateFromBars(newestBrokerSec: number, stepSec: number, nowMs: number = Date.now()): number | null {
  const newest = Number(newestBrokerSec);
  if (!Number.isFinite(newest) || newest <= 0 || !(stepSec > 0)) return null;
  const current = calibratedOffsetMs;
  if (current == null) return null;
  const hour = 3_600_000;
  const behindSec = (nowMs + current) / 1000 - newest;
  if (!(behindSec > stepSec * 2) || behindSec > 6 * 3600) return null;
  let best = current;
  let bestGap = Math.abs(behindSec);
  for (const shift of [-hour, hour, -2 * hour, 2 * hour]) {
    const candidate = current + shift;
    if (!plausible(candidate)) continue;
    const gap = Math.abs((nowMs + candidate) / 1000 - newest);
    if (gap < bestGap - stepSec) {
      bestGap = gap;
      best = candidate;
    }
  }
  if (best === current) return null;
  calibratedOffsetMs = snap(best);
  lastCalibrationNote = `re-calibrated from the broker's own newest bar: ${(calibratedOffsetMs / hour).toFixed(2)}h ahead of UTC`;
  console.log(`[clock] ${lastCalibrationNote}`);
  return calibratedOffsetMs;
}

// A pull's from/to window is handed to the broker in broker server time. With
// no calibration yet the window passes through unchanged — the caller's
// existing behaviour — rather than guessing.
export function trueSecToBrokerSec(trueSec: number): number {
  return calibratedOffsetMs ? Math.round(trueSec + calibratedOffsetMs / 1000) : trueSec;
}

// A bar's open_time comes back stamped in broker server time: true UTC.
export function brokerSecToTrueMs(brokerSec: number): number {
  return calibratedOffsetMs
    ? Number(brokerSec) * 1000 - calibratedOffsetMs
    : Number(brokerSec) * 1000;
}

// Is a pulled bar on its timeframe's grid? The grid is the broker's own: a
// stamp is on-grid when it sits exactly step-milliseconds from the broker's
// epoch in server time, which after the true-UTC conversion means
// (trueMs + offset) aligned to the step. Minute-and-hour timeframes only —
// weekly and monthly buckets are calendar-anchored, not epoch-multiples, so
// their writers rely on the window bounds instead.
export function isBarOnGrid(trueMs: number, stepMs: number): boolean {
  if (!Number.isFinite(Number(trueMs)) || !(stepMs > 0)) return false;
  return ((Number(trueMs) + (calibratedOffsetMs ?? 0)) % stepMs) === 0;
}