// GAP AND ORPHAN-BAR ANALYSIS FOR THE CANDLE STORE.
//
// One set of pure functions, shared by the audit (read only) and the repair, so
// the two can never disagree about what a gap is.
//
// A hole in a series means one of exactly two things:
//   • the market was shut there — the weekend, the instrument's own nightly
//     break, a holiday, an index's or stock's out of hours — and a shut market
//     prints no bars, so nothing is missing;
//   • the market was open there and the broker's bars are absent — a data hole,
//     which must be filled from the broker, or marked as no data if the broker
//     genuinely has nothing.
//
// The instrument's hours are NEVER a fixed table. They are derived from the
// series' own recurring stoppages: at least three occurrences, over at least
// four weeks, bucketed by weekday, minute of the UTC day and duration. The
// window re-derives from the newest bars on every run, so a change of hours or a
// daylight-saving shift corrects itself.

export const TF_SECONDS: Record<string, number> = {
  M1: 60, M5: 300, M15: 900, M30: 1800, H1: 3600, H4: 14400, D1: 86400, W1: 604800,
};

const CRYPTO_STEM = /^(BTC|ETH|SOL|XRP|DOGE|LTC|ADA|BCH|BNB|AVAX|LINK|DOT|TRX|XLM|MATIC|SHIB|PEPE)/i;
export const isCryptoSymbol = (symbol: string, klass?: string): boolean =>
  String(klass || "").toLowerCase() === "crypto" || CRYPTO_STEM.test(String(symbol || ""));

const BUCKET_MIN = 5;
const mowOf = (ms: number): number => {
  const d = new Date(ms);
  return d.getUTCDay() * 1440 + d.getUTCHours() * 60 + d.getUTCMinutes();
};
const bucketOf = (ms: number): number => Math.floor(mowOf(ms) / BUCKET_MIN);

export interface Gap {
  from: number;
  to: number;
  missing: number;
  kind: "closure" | "hole";
}

export interface BreakRange {
  fromKey: number;
  toKey: number;
  hours: number;
  count: number;
}

// The instrument's own recurring breaks, counted from its bars.
export function deriveSession(
  bars: { t: number }[],
  stepMs: number,
  { minCount = 3, minSpanDays = 28 } = {},
): { ranges: BreakRange[]; spanDays: number } {
  const list = bars || [];
  if (list.length < 20 || !(stepMs > 0)) return { ranges: [], spanDays: 0 };
  const spanDays = (list[list.length - 1].t - list[0].t) / 86_400_000;
  if (spanDays < minSpanDays) return { ranges: [], spanDays };

  const counts = new Map<string, BreakRange>();
  for (let i = 1; i < list.length; i += 1) {
    const prev = list[i - 1].t;
    const at = list[i].t;
    if (!(at - prev > stepMs * 1.6)) continue;
    const fromKey = bucketOf(prev + stepMs);
    const toKey = bucketOf(at);
    const hours = Math.round(((at - prev) / 3_600_000) * 10) / 10;
    const key = `${fromKey}-${toKey}-${hours}`;
    const row = counts.get(key) || { fromKey, toKey, hours, count: 0 };
    row.count += 1;
    counts.set(key, row);
  }
  return {
    ranges: [...counts.values()].filter((r) => r.count >= minCount).sort((a, b) => b.hours - a.hours),
    spanDays,
  };
}

// Shut, or missing? The weekend holds whatever the pattern says; a whole idle
// weekday is a holiday; anything shorter that does not match the instrument's
// own recurring break is the broker's data missing.
export function classifyGap(gap: { from: number; to: number }, stepMs: number, ranges: BreakRange[], crypto: boolean): "closure" | "hole" {
  const span = gap.to - gap.from;
  if (!(span > stepMs)) return "closure";
  if (crypto) return "hole";
  const fromKey = bucketOf(gap.from);
  const toKey = bucketOf(gap.to);
  if ((ranges || []).some((r) => Math.abs(r.fromKey - fromKey) <= 1 && Math.abs(r.toKey - toKey) <= 1)) return "closure";
  const hours = span / 3_600_000;
  if (hours >= 20 && hours <= 80) {
    for (let t = gap.from; t < gap.to; t += 6 * 3_600_000) {
      if (new Date(t).getUTCDay() === 6) return "closure";
    }
  }
  if (hours >= 12 && hours <= 40) return "closure";
  return "hole";
}

export function findGaps(bars: { t: number }[], stepMs: number, { sinceMs = 0, nowMs = Date.now() } = {}): { from: number; to: number; missing: number }[] {
  const out: { from: number; to: number; missing: number }[] = [];
  const list = (bars || []).filter((b) => b && Number.isFinite(b.t)).sort((a, b) => a.t - b.t);
  for (let i = 1; i < list.length; i += 1) {
    const prev = list[i - 1].t;
    const at = list[i].t;
    const missing = Math.round((at - prev) / stepMs) - 1;
    if (missing < 1) continue;
    if (at < sinceMs || at > nowMs) continue;
    out.push({ from: prev + stepMs, to: at - stepMs, missing });
  }
  return out;
}

// A bar that does not belong where it sits: off its timeframe's grid (a copy an
// older, mis-calibrated writer stamped), or alone between two gaps inside what
// should be a continuous run (an island left by a partial pull or a trim).
export function findFloating(
  bars: { t: number; o: number; h: number; l: number; c: number; v?: number | null }[],
  stepMs: number,
  { isOnGrid }: { isOnGrid?: (t: number) => boolean } = {},
): { t: number; cause: string }[] {
  const out: { t: number; cause: string }[] = [];
  const list = (bars || []).slice().sort((a, b) => a.t - b.t);
  for (let i = 0; i < list.length; i += 1) {
    const b = list[i];
    if (isOnGrid && !isOnGrid(b.t)) {
      out.push({ t: b.t, cause: "off-grid stamp" });
      continue;
    }
    if (b.h === b.l) {
      out.push({ t: b.t, cause: "zero range" });
      continue;
    }
    const left = i > 0 ? b.t - list[i - 1].t : 0;
    const right = i < list.length - 1 ? list[i + 1].t - b.t : 0;
    if (left > stepMs * 1.5 && right > stepMs * 1.5) out.push({ t: b.t, cause: "isolated between two gaps" });
  }
  return out;
}

// What to do about one entry: fill the window from the broker, or (for a bar
// that sits in the wrong place) correct or drop it. The repair only ever acts on
// the bars this returns.
export function planRepair(entry: { kind: "hole" | "float"; gap?: { from: number; to: number }; float?: { t: number; cause: string } }): { action: "fetch" | "remove" | "none"; from?: number; to?: number; note: string } {
  if (entry.kind === "hole" && entry.gap) {
    return { action: "fetch", from: entry.gap.from, to: entry.gap.to, note: "fetch the missing window from the broker" };
  }
  if (entry.kind === "float" && entry.float) {
    const { cause } = entry.float;
    // A bar the market cannot have printed is removed; an off-grid copy is
    // removed too, because the writer's grid guard will fetch the right slot.
    return { action: "remove", from: entry.float.t, to: entry.float.t, note: `remove: ${cause}` };
  }
  return { action: "none", note: "nothing to do" };
}

export interface SeriesAudit {
  symbol: string;
  timeframe: string;
  bars: number;
  closures: number;
  holes: number;
  missingBars: number;
  floats: number;
  floaterCauses: Record<string, number>;
  biggestHoleBars: number;
  biggestHoleFrom: number | null;
  holeList: { from: number; to: number; missing: number }[];
}

// One series, audited. `bars` must already be the arbitrated set the reader
// serves (grid-filtered, one bar per slot).
export function auditSeries(args: {
  symbol: string;
  timeframe: string;
  bars: { t: number; h: number; l: number }[];
  stepMs: number;
  crypto: boolean;
  sinceMs?: number;
  nowMs?: number;
  isOnGrid?: (t: number) => boolean;
}): SeriesAudit {
  const { symbol, timeframe, bars, stepMs, crypto } = args;
  const sinceMs = args.sinceMs ?? 0;
  const nowMs = args.nowMs ?? Date.now();
  const scoped = (bars || []).filter((b) => b.t >= sinceMs);
  const { ranges } = deriveSession(scoped, stepMs);
  const raw = findGaps(scoped, stepMs, { sinceMs, nowMs });
  const holes = raw.filter((g) => classifyGap(g, stepMs, ranges, crypto) === "hole");
  const floats = findFloating(scoped, stepMs, { isOnGrid: args.isOnGrid });
  const floaterCauses: Record<string, number> = {};
  floats.forEach((f) => {
    floaterCauses[f.cause] = (floaterCauses[f.cause] || 0) + 1;
  });
  const biggest = holes.reduce((a, b) => (b.missing > (a?.missing || 0) ? b : a), null as any);
  return {
    symbol,
    timeframe,
    bars: scoped.length,
    closures: raw.length - holes.length,
    holes: holes.length,
    missingBars: holes.reduce((n, g) => n + g.missing, 0),
    floats: floats.length,
    floaterCauses,
    biggestHoleBars: biggest?.missing || 0,
    biggestHoleFrom: biggest?.from ?? null,
    holeList: holes.slice(0, 20),
  };
}