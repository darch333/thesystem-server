// Data-quality engine.
//
// Free data is not automatically bad data, but it does need checking. Every
// series carries a quality verdict so the scanner can say "DEGRADED" instead of
// quietly presenting a broken chart as fact.

import type { Candle, SeriesQuality } from "./types.ts";
import { tfMs } from "./timeframes.ts";

const isNum = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

// A gap is the market being shut rather than the provider dropping data whenever
// every bar period it skipped falls on a Saturday or Sunday. Walking the skipped
// slots instead of reading the two weekday numbers also covers the
// Friday-to-Monday jump a daily series makes every single week.
function isMarketClosure(from: number, to: number, ms: number): boolean {
  let t = from + ms;
  let slots = 0;
  while (t < to - 1) {
    const day = new Date(t).getUTCDay();
    if (day !== 0 && day !== 6) return false;
    slots += 1;
    t += ms;
    if (slots > 400) return false;
  }
  return true;
}

export function assessQuality(candles: Candle[], timeframe: string, now: number): SeriesQuality {
  const issues: string[] = [];
  if (!candles.length) {
    return { status: "stale", score: 0, issues: ["No candles returned by the provider"], bars: 0, missing: 0, duplicates: 0, invalid: 0, ageMs: 0 };
  }

  const ms = tfMs(timeframe);
  let invalid = 0;
  let duplicates = 0;
  let missing = 0;

  const seen = new Set<number>();
  for (let i = 0; i < candles.length; i += 1) {
    const c = candles[i];
    if (!isNum(c.t) || !isNum(c.o) || !isNum(c.h) || !isNum(c.l) || !isNum(c.c)) invalid += 1;
    else if (c.h < c.l || c.h < Math.max(c.o, c.c) - 1e-9 || c.l > Math.min(c.o, c.c) + 1e-9) invalid += 1;
    if (seen.has(c.t)) duplicates += 1;
    seen.add(c.t);
  }

  // The instrument's own rhythm, not a universal clock. A gap an instrument takes
  // again and again is part of how it trades — the nightly close of a cash index,
  // the daily maintenance break in gold, the weekend everywhere. A gap that
  // happens once is the provider having dropped bars. Counting how often each gap
  // size recurs is what lets every instrument be judged against its own
  // behaviour instead of against the length of a bar.
  const gapCounts = new Map<number, number>();
  const bucketOf = (g: number) => Math.round(g / (ms / 2));
  for (let i = 1; i < candles.length; i += 1) {
    const b = bucketOf(candles[i].t - candles[i - 1].t);
    gapCounts.set(b, (gapCounts.get(b) || 0) + 1);
  }
  const isOrdinaryGap = (g: number) => (gapCounts.get(bucketOf(g)) || 0) >= 3;

  // Freshness follows the same reasoning: a market that is shut has not gone
  // quiet, so the bar may be as old as the longest break the instrument normally
  // takes.
  let longestOrdinary = ms;
  gapCounts.forEach((count, bucket) => {
    if (count >= 3) longestOrdinary = Math.max(longestOrdinary, bucket * (ms / 2));
  });
  const staleLimit = Math.max(ms * 3, longestOrdinary * 2);

  // Daily and weekly bars carry no reliable clock: this feed stamps an FX daily
  // bar anywhere between the previous evening and the day itself, and a market
  // holiday is indistinguishable from a dropped bar at that granularity. So a
  // daily series is judged on the number of bars a year it holds, below, rather
  // than on whether every slot is filled.
  const isDaily = ms >= 86400000;
  if (!isDaily) {
    for (let i = 1; i < candles.length; i += 1) {
      const gap = candles[i].t - candles[i - 1].t;
      if (gap > ms * 1.6 && !isOrdinaryGap(gap) && !isMarketClosure(candles[i - 1].t, candles[i].t, ms)) missing += 1;
    }
  }

  const last = candles[candles.length - 1].t;
  const ageMs = Math.max(0, now - (last + ms));

  let score = 100;
  if (invalid) {
    score -= Math.min(30, invalid * 2);
    issues.push(`${invalid} candle${invalid > 1 ? "s" : ""} failed OHLC validation`);
  }
  if (duplicates) {
    score -= Math.min(15, duplicates);
    issues.push(`${duplicates} duplicate timestamp${duplicates > 1 ? "s" : ""}`);
  }
  const spanDays = Math.max(1, (candles[candles.length - 1].t - candles[0].t) / 86400000);

  if (missing) {
    score -= Math.min(25, missing * 2);
    issues.push(`${missing} unexpected gap${missing > 1 ? "s" : ""} in the series`);
  }
  if (isDaily) {
    const perYear = Math.round((candles.length / spanDays) * 365);
    if (perYear < 200) {
      score -= 20;
      issues.push(`Only ${perYear} daily bars a year — a trading instrument should carry around 250`);
    }
  }
  if (candles.length < 60) {
    score -= 20;
    issues.push(`Only ${candles.length} bars — below the 60 needed for reliable structure`);
  }
  if (ageMs > staleLimit) {
    score -= 30;
    issues.push("Last candle is older than this instrument's own trading rhythm allows");
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  const status = score >= 80 && ageMs <= staleLimit ? "ok" : score >= 50 ? "degraded" : "stale";
  if (!issues.length) issues.push("No problems detected");

  return { status, score, issues, bars: candles.length, missing, duplicates, invalid, ageMs };
}

// Signals built on stale or broken data are not signals. This is the gate.
export const isTrustworthy = (q: SeriesQuality): boolean => q.status !== "stale" && q.score >= 55;

// A bar with no range is not an observation of the market.
//
// The feed stamps the still-forming candle with the wall-clock moment of the
// fetch rather than the interval's open time, so every sync adds a flat,
// off-grid bar alongside the real one. Left in, they are not harmless: on some
// series they are a fifth of all bars, which drags the median range down far
// enough to make a steady major look spiky and to make the current bar read as
// a zero-range move. Nothing downstream should ever see one.
export const isRealBar = (c: Candle): boolean => c.h > c.l;

// A malformed candle — a missing, zero or impossible price — never belongs in
// a series: every boundary (write, merge, read) rejects it here, so no
// consumer ever draws one.
export function isValidCandle(c: Candle): boolean {
  if (!c) return false;
  if (![c.t, c.o, c.h, c.l, c.c].every((n) => isNum(n))) return false;
  if (c.t <= 0 || c.o <= 0 || c.h <= 0 || c.l <= 0 || c.c <= 0) return false;
  if (c.h < c.l) return false;
  if (c.o > c.h + 1e-9 || c.o < c.l - 1e-9) return false;
  if (c.c > c.h + 1e-9 || c.c < c.l - 1e-9) return false;
  return true;
}

// ── The scanner's data gates ───────────────────────────────────────────────
//
// The quality engine above reports on a series. These two decide whether the
// series may produce a signal at all.

function atrValues(candles: Candle[], period = 14): number[] {
  const n = candles.length;
  const out: number[] = new Array(n).fill(0);
  if (n < period + 1) return out;
  const tr: number[] = new Array(n).fill(0);
  for (let i = 0; i < n; i += 1) {
    if (i === 0) {
      tr[i] = candles[i].h - candles[i].l;
      continue;
    }
    const p = candles[i - 1].c;
    tr[i] = Math.max(candles[i].h - candles[i].l, Math.abs(candles[i].h - p), Math.abs(candles[i].l - p));
  }
  let prev = tr.slice(1, period + 1).reduce((a, b) => a + b, 0) / period;
  out[period] = prev;
  for (let i = period + 1; i < n; i += 1) {
    prev = (prev * (period - 1) + tr[i]) / period;
    out[i] = prev;
  }
  return out;
}

// A bar whose close jumps more than `maxAtr` average true ranges from the
// previous close is not a price the market traded. It is a bad print, a
// contract roll, or a source glitch, and it is dropped before it can be read as
// a break of structure. Degenerate bars are dropped at the same time.
export function sanitizeBars(candles: Candle[], maxAtr = 5): { candles: Candle[]; rejected: number } {
  const clean = candles.filter(isRealBar).sort((a, b) => a.t - b.t);
  if (clean.length < 20) return { candles: clean, rejected: candles.length - clean.length };

  const atr = atrValues(clean);
  const out: Candle[] = [];
  let rejected = candles.length - clean.length;

  for (let i = 0; i < clean.length; i += 1) {
    const reference = i > 0 ? atr[i - 1] : 0;
    if (reference > 0 && Math.abs(clean[i].c - clean[i - 1].c) > reference * maxAtr) {
      rejected += 1;
      continue;
    }
    out.push(clean[i]);
  }
  return { candles: out, rejected };
}

// A symbol is stale when its last bar is older than `periods` bar periods.
// A market that is shut is not a stale feed, so the weekend and the
// instrument's own ordinary breaks are exempt — otherwise every series would be
// stale from Friday evening to Sunday night, which is not a data fault.
export function staleAfter(lastBarMs: number, timeframe: string, now: number, periods = 2): boolean {
  if (!lastBarMs) return true;
  const ms = tfMs(timeframe);
  const age = Math.max(0, now - (lastBarMs + ms));
  if (age <= ms * periods) return false;
  if (isMarketClosure(lastBarMs, now, ms)) return false;
  return true;
}