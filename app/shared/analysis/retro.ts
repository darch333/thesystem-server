// Retrospective trade breakdowns.
//
// The live scanner reads the market at the last closed bar of the entry
// timeframe. This module runs the exact same engine over real historical
// candles fetched around a journal trade's entry and exit, so a closed trade
// can be explained months later by the same read that would have fired on the
// day: session, structure, momentum, regime and confluence at both ends, plus
// what price actually did between them.
//
// History is fetched per trade, on demand — the rolling candle store only
// keeps recent bars, and a journal reaches further back than that.

import type { Candle } from "../market/types.ts";
import { tfMs } from "../market/timeframes.ts";
import { loadStored } from "../market/feed.ts";
import { symbolConfig, SCANNER_SYMBOLS } from "../scanner/config.ts";
import { assessQuality, sanitizeBars } from "../market/quality.ts";
import { analyseInstrument } from "./analyse.ts";
import type { FrameInput } from "./analyse.ts";

// The same frame set the live readout uses, highest first.
export const RETRO_TIMEFRAMES: string[] = ["D1", "H4", "H1", "M15"];

// How far back each frame is fetched, measured from the trade date, so the
// sliced read at the entry still holds the 120+ bars the entry frame wants.
const LOOKBACK_DAYS: Record<string, number> = { D1: 140, H4: 30, H1: 7, M15: 4 };

const DAY = 86400000;

// ── Symbols ────────────────────────────────────────────────────────────────
// Journal entries are typed by hand ("xau/usd", "Gold"), so normalise before
// anything else sees the value.
const ALIASES: Record<string, string> = {
  GOLD: "XAUUSD",
  XAU: "XAUUSD",
  BTC: "BTCUSD",
  BITCOIN: "BTCUSD",
};

export function normaliseSymbol(raw: any): string | null {
  if (!raw) return null;
  let s = String(raw).toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (ALIASES[s]) s = ALIASES[s];
  // A broker may append an account suffix (XAUUSD.a) — match on the known stem.
  const known = SCANNER_SYMBOLS.map((c) => c.symbol);
  for (const stem of known) {
    if (s === stem || s.startsWith(stem)) return stem;
  }
  return null;
}

export function retroSupported(symbol: any): boolean {
  return normaliseSymbol(symbol) != null;
}

// ── History ────────────────────────────────────────────────────────────────
interface RetroFrame {
  tf: string;
  candles: Candle[];
  source: string;
  sourceLabel: string;
}

async function fetchFrames(
  base44: any,
  symbol: string,
  fromMs: number,
  toMs: number,
): Promise<{ frames: RetroFrame[]; errors: string[] }> {
  const frames: RetroFrame[] = [];
  const errors: string[] = [];
  for (const tf of RETRO_TIMEFRAMES) {
    const from = fromMs - (LOOKBACK_DAYS[tf] || 7) * DAY;
    try {
      // The stored FXRelayer history is the only source: the rolling store
      // keeps recent bars deep enough for every frame the readout uses.
      const all = await loadStored(base44, symbol, tf);
      const inWindow = all.filter((c: Candle) => c.t >= from && c.t <= toMs);
      const { candles } = sanitizeBars(inWindow);
      if (candles.length < 60) {
        errors.push(`${tf}: only ${candles.length} usable bars stored`);
        continue;
      }
      frames.push({ tf, candles, source: "fxrelayer", sourceLabel: "FXRelayer · stored history" });
    } catch (error: any) {
      errors.push(`${tf}: ${String(error?.message || error).slice(0, 100)}`);
    }
  }
  return { frames, errors };
}

// The engine never reads a still-forming bar, so the retrospective read at a
// moment uses every bar that had closed by then — exactly the live rule.
function sliceClosed(frames: RetroFrame[], atMs: number): FrameInput[] {
  return frames
    .map((f) => {
      const candles = f.candles.filter((c) => c.t + tfMs(f.tf) <= atMs);
      return {
        tf: f.tf,
        candles,
        quality: assessQuality(candles, f.tf, atMs),
      };
    })
    .filter((f) => f.candles.length >= 60);
}

function readAt(frames: RetroFrame[], symbol: string, atMs: number) {
  const slices = sliceClosed(frames, atMs);
  if (!slices.length) return null;
  const first = frames[0];
  const cfg = symbolConfig(symbol);
  return analyseInstrument({
    symbol,
    frames: slices,
    providerId: first.source,
    providerLabel: first.sourceLabel,
    providerSymbol: null,
    assetType: cfg?.assetType || null,
    delayed: false,
    now: atMs,
  });
}

// ── Locating the trade in the bars ────────────────────────────────────────
// The journal stores a date, not a timestamp, so the entry and exit are found
// where price actually traded through those levels.

function locateStrict(candles: Candle[], price: number, fromMs: number, toMs: number): Candle | null {
  for (const c of candles) {
    if (c.t < fromMs) continue;
    if (c.t > toMs) break;
    if (price >= c.l && price <= c.h) return c;
  }
  return null;
}

function locateClosest(candles: Candle[], price: number, fromMs: number, toMs: number): Candle | null {
  let fallback: Candle | null = null;
  let fallbackGap = Infinity;
  for (const c of candles) {
    if (c.t < fromMs || c.t > toMs) continue;
    const gap = Math.abs(c.c - price);
    if (gap < fallbackGap) {
      fallbackGap = gap;
      fallback = c;
    }
  }
  return fallback;
}

const compactFactors = (read: any): any[] =>
  (read.factors || []).slice(0, 8).map((f: any) => ({ label: f.label, side: f.side, detail: f.detail }));

const compactRead = (read: any): any => ({
  time: read.analysed_at,
  price: read.price,
  session: read.session,
  session_label: read.session_label,
  regime: read.regime,
  regime_label: read.regime_label,
  regime_confidence: read.regime_confidence,
  direction: read.direction,
  state: read.state,
  grade: read.grade,
  score: read.score,
  confidence: read.confidence,
  trend: read.trend,
  htf_bias: read.htf_bias,
  alignment: read.alignment,
  atr: read.atr,
  volatility: read.volatility,
  structure_sequence: read.structure_sequence,
  invalidation: read.invalidation,
  invalidation_note: read.invalidation_note,
  rr: read.rr,
  risk_distance: read.risk_distance,
  targets: read.targets || [],
  factors: compactFactors(read),
  conflicts: (read.conflicts || []).slice(0, 4),
  key_events: (read.events || []).slice(0, 4).map((e: any) => e.evidence),
  explanation: read.explanation,
});

const fmt = (n: number, digits: number): string => n.toFixed(digits);

// ── The breakdown ──────────────────────────────────────────────────────────

export interface RetroTradeInput {
  entry_price: number;
  exit_price: number;
  trade_date: string;
  direction?: string | null;
  entry_ts?: number | null;
  exit_ts?: number | null;
}

export async function buildTradeBreakdown(
  base44: any,
  symbol: string,
  trade: RetroTradeInput,
): Promise<{ breakdown: any; entry_at: string | null; exit_at: string | null }> {
  const cfg = symbolConfig(symbol);
  const digits = cfg?.digits ?? 2;
  const tradeDateMs = Date.parse(String(trade.trade_date).slice(0, 10));
  if (!Number.isFinite(tradeDateMs)) throw new Error("The trade date could not be read");

  // Search a touch of either price in a window around the trade date.
  const searchFrom = tradeDateMs - 1.5 * DAY;
  const searchTo = tradeDateMs + 3.5 * DAY;
  const entryPrice = Number(trade.entry_price);
  const exitPrice = Number(trade.exit_price);

  const { frames, errors } = await fetchFrames(base44, symbol, searchFrom - LOOKBACK_DAYS.M15 * DAY, searchTo);
  const entryTfCandles = frames.find((f) => f.tf === "M15")?.candles || [];
  if (!entryTfCandles.length) {
    throw new Error(`No historical bars available for ${symbol}${errors.length ? ` (${errors[0]})` : ""}`);
  }

  let entryIdx = -1;
  let exitIdx = -1;
  // Exact moments when the source has them (synced MT5 deals carry both).
  const entryTs = Number(trade.entry_ts) > 0 ? Number(trade.entry_ts) : null;
  const exitTs = Number(trade.exit_ts) > 0 ? Number(trade.exit_ts) : null;
  if (entryTs && exitTs) {
    for (let i = 0; i < entryTfCandles.length; i += 1) {
      if (entryTfCandles[i].t <= entryTs) entryIdx = i;
      else break;
    }
    for (let i = Math.max(entryIdx, 0); i < entryTfCandles.length; i += 1) {
      if (entryTfCandles[i].t <= exitTs) exitIdx = i;
      else break;
    }
    if (exitIdx <= entryIdx) exitIdx = entryIdx + 1 < entryTfCandles.length ? entryIdx + 1 : -1;
  } else {
    // The journal stores a date, not a timestamp: find the trade's own day
    // first, only then widen backwards, then forward.
    const entryBar =
      locateStrict(entryTfCandles, entryPrice, tradeDateMs, tradeDateMs + DAY) ||
      locateStrict(entryTfCandles, entryPrice, searchFrom, tradeDateMs) ||
      locateStrict(entryTfCandles, entryPrice, tradeDateMs + DAY, searchTo) ||
      locateClosest(entryTfCandles, entryPrice, searchFrom, searchTo);
    if (!entryBar) throw new Error(`Price never traded near ${fmt(entryPrice, digits)} in the days around ${trade.trade_date}`);
    entryIdx = entryTfCandles.findIndex((c) => c.t === entryBar.t);
    const afterEntry =
      locateStrict(entryTfCandles, exitPrice, entryBar.t + tfMs("M15"), searchTo) ||
      locateClosest(entryTfCandles, exitPrice, entryBar.t + tfMs("M15"), searchTo);
    exitIdx = afterEntry ? entryTfCandles.findIndex((c) => c.t === afterEntry.t) : -1;
    if (exitIdx <= entryIdx) exitIdx = entryIdx + 1 < entryTfCandles.length ? entryIdx + 1 : -1;
  }
  if (entryIdx < 0) throw new Error(`Price never traded near ${fmt(entryPrice, digits)} in the days around ${trade.trade_date}`);
  const entryAt = entryTs || entryTfCandles[entryIdx].t + tfMs("M15");
  const exitAt = exitIdx >= 0 ? exitTs || entryTfCandles[exitIdx].t + tfMs("M15") : null;

  const entryRead = readAt(frames, symbol, entryAt);
  if (!entryRead) throw new Error("Not enough closed history before the entry for a reliable read");

  const exitRead = exitAt ? readAt(frames, symbol, exitAt) : null;

  // ── How it played out, on the bars between entry and exit ──
  const long = trade.direction ? trade.direction === "buy" : exitPrice >= entryPrice;
  const dirSign = long ? 1 : -1;
  const path = exitIdx >= 0 ? entryTfCandles.slice(entryIdx, exitIdx + 1) : [];
  let mfe = 0;
  let mae = 0;
  for (const c of path) {
    const fav = dirSign > 0 ? c.h - entryPrice : entryPrice - c.l;
    const adv = dirSign > 0 ? c.l - entryPrice : entryPrice - c.h;
    if (fav > mfe) mfe = fav;
    if (adv < mae) mae = adv;
  }
  const engineRisk = entryRead.risk_distance != null && entryRead.risk_distance > 0 ? entryRead.risk_distance : null;
  const atrValue = entryRead.atr || null;
  const mfeR = engineRisk ? Number((mfe / engineRisk).toFixed(2)) : null;
  const maeR = engineRisk ? Number((mae / engineRisk).toFixed(2)) : null;
  const realizedR = engineRisk ? Number((dirSign * (exitPrice - entryPrice) / engineRisk).toFixed(2)) : null;

  const targetsHit = (entryRead.targets || [])
    .filter((t: any) => t.price != null && path.length && (long ? Math.max(...path.map((c) => c.h)) >= t.price : Math.min(...path.map((c) => c.l)) <= t.price))
    .map((t: any) => t.label || t.price);
  const stopHit = Boolean(
    entryRead.invalidation != null && path.length && (long ? Math.min(...path.map((c) => c.l)) <= entryRead.invalidation : Math.max(...path.map((c) => c.h)) >= entryRead.invalidation),
  );

  const rUnit = engineRisk
    ? "R"
    : atrValue
      ? `× ATR (ATR ${fmt(atrValue, digits)})`
      : "";
  const mfeText = mfeR != null ? `+${mfeR.toFixed(2)}R` : atrValue ? `+${(mfe / atrValue).toFixed(2)}× ATR` : fmt(mfe, digits);
  const maeText = maeR != null ? `${maeR.toFixed(2)}R` : atrValue ? `${(mae / atrValue).toFixed(2)}× ATR` : fmt(mae, digits);

  // ── The verdict, in the readout's plain voice ──
  const sameSide = !trade.direction || (entryRead.direction === (long ? "buy" : "sell"));
  const verdict: string[] = [];
  verdict.push(
    `At entry the engine was reading ${entryRead.direction} ${String(entryRead.state || "").toUpperCase()} — grade ${entryRead.grade || "n/a"}, score ${entryRead.score}/100 — and your trade sat on ${sameSide ? "the same side of that read" : "the opposite side of that read"}.`,
  );
  verdict.push(
    `Entry came in the ${entryRead.session_label || entryRead.session || "n/a"} session, regime ${entryRead.regime_label || entryRead.regime || "n/a"}, ${entryRead.trend || "trend unclear"}.`,
  );
  if (path.length) {
    const hours = ((entryTfCandles[exitIdx].t - entryTfCandles[entryIdx].t) / 3600000).toFixed(1);
    verdict.push(
      `Once live, price travelled +${mfeText}${rUnit === "R" ? "R" : ""} in your favour at best and ${maeText}${rUnit === "R" ? "R" : ""} against you at worst across ${path.length} M15 bars (about ${hours}h)${targetsHit.length ? `, tagging ${targetsHit.join(" and ")}` : ""}${stopHit ? ", with the engine's invalidation level traded through at some point" : ""}.`,
    );
  } else {
    verdict.push("The exit could not be located in the historical bars, so the path between entry and exit is not measured.");
  }
  if (exitRead) {
    verdict.push(
      `By exit the read was ${exitRead.direction} ${String(exitRead.state || "").toUpperCase()} (score ${exitRead.score}/100), regime ${exitRead.regime_label || exitRead.regime || "n/a"}.`,
    );
  }
  if (realizedR != null) {
    verdict.push(`Measured against the engine's own invalidation at ${fmt(entryRead.invalidation, digits)}, the trade realised ${realizedR > 0 ? "+" : ""}${realizedR.toFixed(2)}R.`);
  }

  const breakdown: any = {
    symbol,
    name: cfg?.name || symbol,
    digits,
    entry_tf: "M15",
    source_label: frames[0]?.sourceLabel || null,
    generated_note: "Rebuilt from real historical candles by the same engine that reads the market live.",
    entry: compactRead(entryRead),
    exit: exitRead ? compactRead(exitRead) : null,
    played_out: {
      entry_at: new Date(entryAt).toISOString(),
      exit_at: exitAt ? new Date(exitAt).toISOString() : null,
      bars_held: exitIdx >= 0 ? exitIdx - entryIdx : null,
      direction: long ? "buy" : "sell",
      mfe_price: Number(mfe.toFixed(digits)),
      mfe_r: mfeR,
      mae_price: Number(mae.toFixed(digits)),
      mae_r: maeR,
      engine_risk_distance: engineRisk ? Number(engineRisk.toFixed(digits)) : null,
      engine_invalidation: entryRead.invalidation ?? null,
      realized_r: realizedR,
      targets_hit: targetsHit,
      stop_hit: stopHit,
    },
    verdict,
    errors: errors.length ? errors : undefined,
  };

  return {
    breakdown,
    entry_at: new Date(entryAt).toISOString(),
    exit_at: exitAt ? new Date(exitAt).toISOString() : null,
  };
}