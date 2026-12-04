// THE ONE PLACE A FXRELAYER BARS WINDOW AND TIMEFRAME CODE ARE BUILT.
//
// FXRelayer's bars endpoint — GET /sessions/{id}/bars/{symbol} — takes:
//   timeframe  an uppercase code from the set below, exactly
//   from, to   integer epoch SECONDS on the broker's clock (never milliseconds)
//   limit      1..1000 bars per page, with next_cursor for the rest
//
// FXRelayer support (Kymani, 13 Nov 2026) reported three faults in how this app
// asked for M1 bars:
//   1. "unsupported timeframe" answers on M1 pulls;
//   2. requests that ask for several days of M1 in a single call;
//   3. from/to values that are not whole minutes — they must both sit on the
//      timeframe's own boundary, the lower edge rounded DOWN and the upper
//      edge rounded UP, so every request targets full, uniform candles.
//
// So: every timeframe code is mapped here, every window is aligned here, and
// every window longer than one page's worth of bars is split here. The walker
// in bars.ts does nothing but send what this module hands it, which is why
// every job — chart, catch-up, gap heal, tail refresh, backfill, repair,
// replay, scanner — builds its request the same way.
//
// What the integration manual this app holds (the spec block at the top of
// bars.ts) states: timeframe (M1..MN1), from/to integer broker-clock seconds,
// limit 1..1000, cursor, as_of, and a request spanning at most 366 days. It
// does NOT state a per-timeframe maximum number of bars, a per-timeframe
// maximum range, or a distinct "unsupported timeframe" error. So the chunk size
// below is the smallest value that can be proven safe: one relay page (1000
// bars), which for M1 is 16h40m and therefore never more than a single day.

export const RELAY_TF_SECONDS: Record<string, number> = {
  M1: 60,
  M3: 180,
  M5: 300,
  M15: 900,
  M30: 1800,
  H1: 3600,
  H2: 7200,
  H4: 14400,
  H6: 21600,
  H12: 43200,
  D1: 86400,
};

export const RELAY_TIMEFRAMES: string[] = Object.keys(RELAY_TF_SECONDS);

// The largest page the relay returns in one call.
export const BARS_PER_CHUNK = 1000;

// The longest stretch one request may cover. The relay refuses a request
// spanning more than 366 days, so a chunk is capped by BOTH rules: 1,000 bars
// and this span. Without the span cap a 600-slot daily read asked for 599 days
// in one call — a window the relay can only reject — while a 1,000-bar daily
// chunk would ask for 1,000 days. 365 days sits safely inside the limit.
export const MAX_SPAN_SECONDS = 365 * 24 * 3600;

// Labels a URL or a form may carry, resolved to the relay's own code.
const LABEL_ALIASES: Record<string, string> = {
  '1M': 'M1', '1MIN': 'M1',
  '3M': 'M3',
  '5M': 'M5',
  '15M': 'M15',
  '30M': 'M30',
  '1H': 'H1', '60M': 'H1',
  '2H': 'H2', '120M': 'H2',
  '4H': 'H4', '240M': 'H4',
  '6H': 'H6',
  '12H': 'H12',
  '1D': 'D1', 'D': 'D1',
};

// A timeframe the relay does not serve. Thrown before any HTTP call is made, so
// an unsupported code can never leave the app as a request.
export class UnsupportedTimeframeError extends Error {
  code = 'unsupported_timeframe';
  timeframe: string;
  constructor(timeframe: string) {
    super(
      `Unsupported timeframe "${timeframe}" — FXRelayer serves ${RELAY_TIMEFRAMES.join(', ')}.`,
    );
    this.name = 'UnsupportedTimeframeError';
    this.timeframe = timeframe;
  }
}

// The exact code to send, or a thrown rejection. Case and whitespace are
// normalised; anything outside the supported set is refused here.
export function relayTimeframe(timeframe: unknown): string {
  const raw = String(timeframe ?? '').trim().toUpperCase().replace(/\s+/g, '');
  if (RELAY_TF_SECONDS[raw]) return raw;
  const alias = LABEL_ALIASES[raw];
  if (alias) return alias;
  throw new UnsupportedTimeframeError(String(timeframe ?? ''));
}

export function isRelayTimeframe(timeframe: unknown): boolean {
  try {
    relayTimeframe(timeframe);
    return true;
  } catch {
    return false;
  }
}

// The timeframe's own boundary, in seconds.
export function tfStepSeconds(timeframe: unknown): number {
  return RELAY_TF_SECONDS[relayTimeframe(timeframe)];
}

export function alignDown(sec: number, step: number): number {
  return Math.floor(Number(sec) / step) * step;
}

export function alignUp(sec: number, step: number): number {
  return Math.ceil(Number(sec) / step) * step;
}

// The window as the relay must receive it, in broker-clock seconds:
//   from  rounded DOWN to the timeframe's boundary
//   to    rounded UP to the timeframe's boundary
// and, at the live edge, never past the last boundary that has actually closed,
// so a request can never ask for a candle in the future.
//
// `nowSec` is the current second ON THE SAME CLOCK as from/to — the walker
// passes the broker's own now, because a broker three hours ahead is three
// hours further into its day than UTC is.
export function alignWindow(
  timeframe: unknown,
  fromSec: number,
  toSec: number,
  nowSec: number = Math.floor(Date.now() / 1000),
): { from: number; to: number } {
  const step = tfStepSeconds(timeframe);
  const from = alignDown(Number.isFinite(Number(fromSec)) ? Number(fromSec) : 0, step);
  let to = alignUp(Number.isFinite(Number(toSec)) ? Number(toSec) : 0, step);

  // A window that reaches the present ends at the newest closed boundary.
  if (Number(toSec) >= nowSec) {
    const closed = alignDown(nowSec, step);
    if (to > closed) to = closed;
  }
  // A window with nothing in it still holds one whole candle behind the edge.
  if (to <= from) {
    const back = Math.max(0, to - step);
    if (back < to) return { from: back, to };
    return { from, to: from + step };
  }
  return { from, to };
}

// The window split into contiguous requests of at most BARS_PER_CHUNK bars.
// Chunks are adjacent — each one ends exactly where the next begins — so the
// bars merge with no gap and no duplicate at the join.
export function splitWindow(
  timeframe: unknown,
  fromSec: number,
  toSec: number,
): Array<{ from: number; to: number }> {
  const step = tfStepSeconds(timeframe);
  const span = Math.max(step, Math.min(Math.floor(BARS_PER_CHUNK * step), MAX_SPAN_SECONDS));
  const chunks: Array<{ from: number; to: number }> = [];
  let start = alignDown(fromSec, step);
  const end = alignUp(toSec, step);
  while (start < end) {
    const stop = Math.min(start + span, end);
    chunks.push({ from: start, to: stop });
    start = stop;
  }
  return chunks;
}

// How many requests a window needs — used by callers to plan a budget, and by
// the proof run to check the split.
export function chunkCount(timeframe: unknown, fromSec: number, toSec: number): number {
  return splitWindow(timeframe, fromSec, toSec).length;
}