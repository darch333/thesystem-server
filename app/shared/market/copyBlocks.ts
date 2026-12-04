// Re-stamped copy blocks.
//
// A writer that ran while the broker clock offset was wrong (a diagnostic fill)
// can stamp a stretch of already-stored bars at later bucket times: a run of
// candles whose open, high, low, close and volume match an earlier run exactly,
// sitting at bucket times whose real path was never kept under. Drawn, such a
// block reads as a flattened, repeating band, and its edges read as price gaps
// that never happened.
//
// The read drops the later copy and keeps the earliest occurrence — the real
// one — for every series and timeframe. This is a read-side rule only: nothing
// here touches stored data.

import type { Candle } from "./types.ts";
import { isOnGrid, tfMs } from "./timeframes.ts";

// A block has to repeat at least this many bars to count as a copy: three
// exact matches in a row (price and volume) is beyond what real trading
// produces by chance, while two can still happen in a dead-quiet stretch.
const MIN_RUN = 3;
// How far back a copy's source may sit — deep enough for every shifted block
// the diagnostic fills produced (their offsets ran to a few hundred bars).
const MAX_LOOKBACK = 600;
// A copy always repeats content from at least the bar before the previous one:
// a one-bar offset is the still-forming / placeholder pattern, not a block.
const MIN_OFFSET = 2;

const contentKey = (c: Candle): string =>
  `${c.o}|${c.h}|${c.l}|${c.c}|${c.v == null ? -1 : c.v}`;

export function dropRestampedCopies(bars: Candle[]): Candle[] {
  const n = bars.length;
  if (n < MIN_RUN * 2) return bars;
  const keys = bars.map(contentKey);
  const keep = new Array<boolean>(n).fill(true);
  let i = 1;
  while (i < n) {
    if (!keep[i]) {
      i += 1;
      continue;
    }
    let drop: number | null = null;
    for (let d = MIN_OFFSET; d <= MAX_LOOKBACK; d += 1) {
      const src = i - d;
      if (src < 0) break;
      // Only earlier content that survived the walk is compared against — a
      // copy of a copy is a copy of what its source was dropped for.
      if (!keep[src] || keys[i] !== keys[src]) continue;
      let run = 1;
      while (i + run < n && src + run < n && keys[i + run] === keys[src + run]) run += 1;
      if (run >= MIN_RUN) {
        drop = run;
        break;
      }
    }
    if (drop) {
      for (let k = 0; k < drop; k += 1) keep[i + k] = false;
      i += drop;
    } else {
      i += 1;
    }
  }
  if (keep.every(Boolean)) return bars;
  return bars.filter((_, idx) => keep[idx]);
}

// ONE CANDLE PER SLOT, ACROSS THE BROKER'S TWO CLOCKS.
//
// The store holds H4 and D1 history written under both of the broker's clocks
// (+3h under summer time, +2h under winter). Both are real bars, so neither may
// be thrown away — but where the current clock's grid already covers a stretch,
// the other grid's bar for that same stretch is a copy and would draw a second
// candle beside the first.
//
// The rule is the one the chart reader applies: a bar on the current grid is
// always served; a bar on the other grid is served only where no current-grid
// bar sits within half a candle of it. A series stamped wholly on the other
// clock therefore still serves in full, and a mixed series serves one candle per
// slot. Read-side only: nothing here touches stored data.
export function dropOtherClockCopies(bars: Candle[], timeframe: string): Candle[] {
  const step = tfMs(timeframe);
  if (!step || bars.length < 2) return bars;
  const current = bars.filter((c) => isOnGrid(c.t, timeframe));
  // No current-clock bar at all: this series was written wholly on the other
  // clock, so all of it is served.
  if (!current.length) return bars;
  const times = current.map((c) => c.t);
  const half = Math.max(1, Math.floor(step / 2));
  const covered = (t: number): boolean => {
    let lo = 0;
    let hi = times.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (times[mid] < t) lo = mid + 1;
      else hi = mid;
    }
    const before = lo > 0 ? t - times[lo - 1] : Infinity;
    const after = lo < times.length ? times[lo] - t : Infinity;
    return Math.min(before, after) <= half;
  };
  return bars.filter((c) => isOnGrid(c.t, timeframe) || !covered(c.t));
}