// Candle storage.
//
// Candles are kept as one compact record per instrument and timeframe rather
// than one record per bar — a year of 15-minute gold is 25,000 bars, and 25,000
// database rows per instrument would be absurd. Each record holds a rolling
// window of recent bars, updated incrementally: only bars newer than the last
// stored one are appended, so a refresh costs one read and one write.

import type { Candle } from "./types.ts";
import { isRealBar, isValidCandle } from "./quality.ts";

export const MAX_BARS = 600;

// A stored record's field has a hard size ceiling, and a busy timeframe can run
// past it. Rather than fail the write, the window is shortened from the oldest
// end until it fits — the engine needs recent structure, not ancient structure.
export const MAX_FIELD_CHARS = 14000;
const MIN_BARS = 120;

function packWithinLimit(candles: Candle[]): { json: string; count: number } {
  let window = candles.slice(-MAX_BARS);
  let json = packBars(window);
  while (json.length > MAX_FIELD_CHARS && window.length > MIN_BARS) {
    window = window.slice(50); // drop the oldest bars, keep the newest
    json = packBars(window);
  }
  return { json, count: window.length };
}

export const seriesKey = (symbol: string, timeframe: string): string => `${symbol}:${timeframe}`;

// Compact wire form: [time, open, high, low, close, volume]. Prices are rounded
// to six decimals, which is more precision than any instrument on the board
// quotes, and keeps a 700-bar series to a few tens of kilobytes.
const round = (n: number): number => Math.round(n * 1e6) / 1e6;

// One guard for every stored bar, whatever wrote it — the quote fold, the deep
// backfill, the gap healer, a repair. A bar the market cannot have printed is
// never packed: a stamp in the future (a mis-calibrated broker clock stamped
// bars hours ahead), a non-finite or zero price, or a high/low that does not
// contain its own open and close. Those were what drew a folded, flat candle
// at the right edge of the chart. Their high and low are repaired rather than
// dropped, so a body that pokes out of its own wick is still a drawable candle.
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;

export const barCannotBeStored = (c: Candle, now = Date.now()): boolean =>
  !Number.isFinite(c?.t) ||
  c.t <= 0 ||
  c.t > now + FUTURE_TOLERANCE_MS ||
  ![c.o, c.h, c.l, c.c].every((n) => Number.isFinite(n) && n > 0) ||
  c.h < c.l;

const repairBar = (c: Candle): Candle => ({
  ...c,
  h: Math.max(c.h, c.o, c.c),
  l: Math.min(c.l, c.o, c.c),
});

export const packBars = (candles: Candle[]): string => {
  const now = Date.now();
  const kept: Candle[] = [];
  let dropped = 0;
  (candles || []).forEach((c) => {
    if (barCannotBeStored(c, now)) {
      dropped += 1;
      return;
    }
    kept.push(repairBar(c));
  });
  if (dropped) console.warn(`[store] dropped ${dropped} un-storable bar(s) before packing`);
  return JSON.stringify(
    kept.map((c) => [c.t, round(c.o), round(c.h), round(c.l), round(c.c), c.v == null ? -1 : round(c.v)]),
  );
};

export const unpackBars = (raw: any): Candle[] => {
  if (!raw) return [];
  let bars: any = raw;
  if (typeof raw === "string") {
    try {
      bars = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(bars)) return [];
  return bars
    .filter((b) => Array.isArray(b) && b.length >= 5)
    .map((b) => ({
      t: Number(b[0]),
      o: Number(b[1]),
      h: Number(b[2]),
      l: Number(b[3]),
      c: Number(b[4]),
      v: b.length > 5 && Number(b[5]) >= 0 ? Number(b[5]) : null,
    }))
    .filter((c) => isValidCandle(c))
    .sort((a, b) => a.t - b.t);
};

// Duplicate copies of one bar exist while the store carries chunks written by
// older writers. A reader walking those chunks oldest-first must land on the
// freshest broker bar: a fold placeholder — a bar with no volume that a quote
// fold built — never overwrites a real broker bar, and when two real copies
// exist the newer chunk's copy wins, because the newest chunk is the one the
// gap heals and appends last rewrote with the broker's own bars.
export function putBarPreferReal(byTime: Map<number, Candle>, c: Candle) {
  const prev = byTime.get(c.t);
  if (!prev || !(prev.v != null && c.v == null)) byTime.set(c.t, c);
}

// Merge incoming bars into what is already stored. A bar already present is
// replaced (the last bar of a series is still forming and changes as it does),
// anything older is dropped, and the window is trimmed to MAX_BARS.
export function mergeBars(existing: Candle[], incoming: Candle[]): Candle[] {
  const byTime = new Map<number, Candle>();
  existing.forEach((c) => byTime.set(c.t, c));
  incoming.forEach((c) => {
    const prev = byTime.get(c.t);
    // The broker's complete bar always outranks a bar a quote fold built: a
    // placeholder (no volume) may fill an empty slot but never overwrite a real
    // bar the broker confirmed for the same slot.
    if (prev && prev.v != null && c.v == null) return;
    byTime.set(c.t, c);
  });
  // Degenerate bars are dropped rather than stored. The feed emits a flat,
  // off-grid bar for the still-forming candle on every sync, and since it lands
  // on a timestamp of its own it is never overwritten by the finished bar — it
  // just accumulates. Keeping them out here means no consumer has to know about
  // them, and the next sync also clears out any already sitting in the series.
  return [...byTime.values()]
    .filter(isValidCandle)
    .sort((a, b) => a.t - b.t)
    .slice(-MAX_BARS);
}

export async function loadStoredSeries(base44: any, symbol: string, timeframe: string): Promise<Candle[]> {
  const res = await base44.asServiceRole.entities.MarketCandle.filter(
    { key: seriesKey(symbol, timeframe) },
    { limit: 1 },
  );
  const record = (res?.items || [])[0];
  return record ? unpackBars(record.bars) : [];
}

// Every stored series for a set of keys in a single read. The sync wants the
// whole board at once, and the entity API is rate-limited — asking for one key
// at a time would be ninety round-trips for one pass.
export async function loadStoredSeriesFor(base44: any, keys: string[]): Promise<Record<string, Candle[]>> {
  const out: Record<string, Candle[]> = {};
  if (!keys.length) return out;
  const res = await base44.asServiceRole.entities.MarketCandle.filter(
    { key: { $in: keys } },
    { limit: 500, fields: ["key", "bars"] },
  );
  (res?.items || []).forEach((r: any) => {
    if (r?.key) out[r.key] = unpackBars(r.bars);
  });
  return out;
}

// The stored record for one series, built but not written — so a whole pass over
// the board can gather its work up and commit it in a single call.
export function seriesRecord(
  symbol: string,
  timeframe: string,
  candles: Candle[],
  meta: {
    source: string;
    sourceLabel: string;
    role?: "tradeable" | "context";
    providerSymbol?: string | null;
    assetType?: string | null;
    quality: { status: string; score: number; issues: string[] };
  },
) {
  const packed = packWithinLimit(candles);
  const trimmed = candles.slice(-packed.count);
  return {
    key: seriesKey(symbol, timeframe),
    symbol,
    timeframe,
    // A context instrument describes the environment and is never scanned for
    // setups. The role is stored with the series so nothing downstream has to
    // guess which kind of series it is looking at.
    role: meta.role || "tradeable",
    source: meta.source,
    source_label: meta.sourceLabel,
    provider_symbol: meta.providerSymbol || null,
    asset_type: meta.assetType || null,
    bars: packed.json,
    bar_count: packed.count,
    first_time: trimmed.length ? new Date(trimmed[0].t).toISOString() : null,
    last_time: trimmed.length ? new Date(trimmed[trimmed.length - 1].t).toISOString() : null,
    last_bar_ms: trimmed.length ? trimmed[trimmed.length - 1].t : 0,
    quality_status: meta.quality.status,
    quality_score: meta.quality.score,
    quality_issues: meta.quality.issues,
  };
}

// One write for a whole pass over the board. The entity API is rate-limited, and
// ninety separate upserts inside a five-minute window do not get through.
export async function saveStoredSeriesBulk(base44: any, records: any[]): Promise<void> {
  if (!records.length) return;
  const { writeSeriesChunks } = await import("./writeChunks.ts");
  await writeSeriesChunks(base44, records);
}

export async function saveStoredSeries(
  base44: any,
  symbol: string,
  timeframe: string,
  candles: Candle[],
  meta: { source: string; sourceLabel: string; quality: { status: string; score: number; issues: string[] } },
): Promise<number> {
  const record = seriesRecord(symbol, timeframe, candles, meta);
  await saveStoredSeriesBulk(base44, [record]);
  return record.bar_count;
}

// Every timeframe stored for one instrument, ready for the analysis engine.
export async function loadInstrumentFrames(
  base44: any,
  symbol: string,
  timeframes: string[],
): Promise<{ tf: string; candles: Candle[]; quality: any }[]> {
  const keys = timeframes.map((tf) => seriesKey(symbol, tf));
  const res = await base44.asServiceRole.entities.MarketCandle.filter({ key: { $in: keys } }, { limit: 20 });
  const records = res?.items || [];

  return timeframes
    .map((tf) => {
      const rec = records.find((r: any) => r.timeframe === tf);
      if (!rec) return null;
      return {
        tf,
        candles: unpackBars(rec.bars),
        quality: {
          status: rec.quality_status || "degraded",
          score: Number(rec.quality_score ?? 0),
          issues: rec.quality_issues || [],
          bars: rec.bar_count || 0,
          missing: 0,
          duplicates: 0,
          invalid: 0,
          ageMs: rec.last_bar_ms ? Date.now() - rec.last_bar_ms : 0,
        },
      };
    })
    .filter((f): f is { tf: string; candles: Candle[]; quality: any } => f != null && f.candles.length > 0);
}