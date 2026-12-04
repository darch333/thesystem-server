// Timeframes and the relationship between them.

import type { Candle } from "./types.ts";
import { getBrokerClockOffset } from "../fxrelayer/clock.ts";

export const TIMEFRAMES = ["M1", "M5", "M15", "M30", "H1", "H4", "D1", "W1"];

export const TF_MS: Record<string, number> = {
  M1: 60_000,
  M5: 300_000,
  M15: 900_000,
  M30: 1_800_000,
  H1: 3_600_000,
  H4: 14_400_000,
  D1: 86_400_000,
  W1: 604_800_000,
};

export const TF_LABEL: Record<string, string> = {
  M1: "1 minute",
  M5: "5 minute",
  M15: "15 minute",
  M30: "30 minute",
  H1: "1 hour",
  H4: "4 hour",
  D1: "Daily",
  W1: "Weekly",
};

// The ladder the engine reads, highest first. Higher timeframes set the
// context; the lower ones only ever refine the entry inside it.
export const ANALYSIS_LADDER = ["D1", "H4", "H1", "M15", "M5"];

export const tfMs = (tf: string): number => TF_MS[tf] || TF_MS.H1;

// A bar belongs exactly on its timeframe's broker grid. The broker stamps bars
// in its own server time, which runs a whole number of hours ahead of UTC and
// MOVES with its summer time: +3h under EEST and +2h under EET.
//
// The read side used to hard-code +3h. The writers measure the offset
// (fxrelayer/clock.ts), so when the broker left summer time every stored H4 and
// D1 bar — stamped at the +2h residue — was rejected on read, and both frames
// served nothing for every instrument. The read therefore tests the MEASURED
// offset first, exactly as the writers do, and accepts the other known offset
// too: a daylight-saving change can never blank a chart again. Frames of an
// hour or less are unaffected — every whole-hour offset lands on the same
// boundary for them.
export const BROKER_CLOCK_OFFSETS_MS = [10_800_000, 7_200_000]; // EEST +3h, EET +2h

// A bar on EITHER known broker grid. The store holds history written under both
// (the broker's summer and winter clock), so both are real bars — never copies
// to be refused.
export function isOnBrokerGrid(t: number, tf: string): boolean {
  if (tf === "W1") return (t - 3 * 86_400_000) % TF_MS.W1 === 0; // Monday 00:00 UTC
  const ms = TF_MS[tf];
  if (!ms) return true;
  return BROKER_CLOCK_OFFSETS_MS.some((off) => (t + off) % ms === 0);
}

// The grid the CURRENT writer stamps on: the measured offset, exactly as
// fxrelayer/clock.ts writes bars. Readers prefer this one, so a bar re-read
// under today's clock can never sit beside the copy written under the old one
// and draw the same market stretch twice.
//
// Until the offset has been measured (a cold instance), both known offsets are
// accepted: serving a series on the other clock is always better than serving
// nothing.
export function isOnGrid(t: number, tf: string): boolean {
  if (tf === "W1") return (t - 3 * 86_400_000) % TF_MS.W1 === 0; // Monday 00:00 UTC
  const ms = TF_MS[tf];
  if (!ms) return true;
  const calibrated = getBrokerClockOffset();
  if (calibrated == null) return isOnBrokerGrid(t, tf);
  return (t + calibrated) % ms === 0;
}

// Series written by the EOD/quote providers (Marketstack, Yahoo, Twelve Data)
// are stamped on the plain UTC grid — clean epoch multiples — while the broker
// stamps in its own server time (UTC+3). A read must test the grid the series'
// own writer used: a provider-written series read against the broker grid
// loses every bar, and a broker series read against plain UTC would accept the
// mis-calibrated copies the old writers stamped. Yahoo's US10Y and US13W
// hourly stamps sit twenty minutes past the hour — accepted for those two
// series on H1.
const PROVIDER_SOURCES = new Set(["marketstack", "yahoo", "twelvedata", "twelve"]);
const YAHOO_H1_OFFSET_SYMBOLS = new Set(["US10Y", "US13W"]);
const YAHOO_H1_OFFSET_MS = 1_200_000;

export function isBarOnAnyGrid(t: number, tf: string, source?: string, symbol?: string): boolean {
  const src = String(source || "").toLowerCase();
  if (PROVIDER_SOURCES.has(src)) {
    const ms = tfMs(tf);
    if (!ms) return true;
    if (t % ms === 0) return true;
    if (src === "yahoo" && tf === "H1" && (!symbol || YAHOO_H1_OFFSET_SYMBOLS.has(symbol))) {
      return (t - YAHOO_H1_OFFSET_MS) % ms === 0;
    }
    return false;
  }
  // A handful of thin broker series trade on a plain UTC session: the broker
  // stamps their 4-hour and daily buckets on the pure epoch, not the +3h
  // server grid (verified bar-for-bar against the broker: BTCEUR, BNBUSD,
  // NAS100ft.r, ABBV.24H, ABBVIE and XAUEUR return epoch-aligned H4/D1 stamps). Either
  // alignment is accepted for those series only — the strict broker grid
  // stays the rule for everything else.
  if (isUtcSessionSymbol(symbol) && (tf === "H4" || tf === "D1") && t % TF_MS[tf] === 0) return true;
  // The context instruments the broker now offers (the dollar index, crude,
  // volatility) are environment series, never scanned and never traded. Their
  // daily and 4-hour buckets are stamped at the server's own session boundary,
  // which has moved across the series' lifetime, so the strict broker grid
  // would drop most of their history. Their broker bars are accepted as
  // written.
  if (CONTEXT_BROKER_SYMBOLS.has(String(symbol || "").toUpperCase()) && (tf === "H4" || tf === "D1")) return true;
  return isOnGrid(t, tf);
}

// THE READ-SIDE GUARD. A bar is readable when it sits on the grid the series'
// own writer used — the measured broker offset, a provider's UTC grid, or the
// series' own UTC-session grid — and, failing that, on the broker's OTHER known
// summer-time grid. Only those two cases are ever served, so a store that holds
// history written under both clocks keeps all of its real history, while a bar
// an old writer stamped hours off any broker clock is still refused.
//
// This is the guard every reader shares: the chart reader, the scanner's board
// read and the live feed's stored tail. Writers keep their own stricter test.
export function isBarReadable(t: number, tf: string, source?: string, symbol?: string): boolean {
  if (isBarOnAnyGrid(t, tf, source, symbol)) return true;
  const src = String(source || "").toLowerCase();
  // A provider-written series is stamped on the plain UTC grid, never on a
  // broker clock: the fallback must not read broker buckets into it.
  if (PROVIDER_SOURCES.has(src)) return false;
  return isOnBrokerGrid(t, tf);
}

// The cross-market context instruments' internal names. Environment data only.
export const CONTEXT_BROKER_SYMBOLS = new Set(["DXY", "US10Y", "US13W", "OIL", "VIX"]);

// The symbols whose broker stamps are true UTC rather than broker server time.
export const UTC_SESSION_SYMBOLS = new Set(["BTCEUR", "BNBUSD", "NAS100FT.R", "ABBV.24H", "ABBVIE", "XAUEUR"]);

export function isUtcSessionSymbol(symbol?: string): boolean {
  return UTC_SESSION_SYMBOLS.has(String(symbol || "").toUpperCase());
}

// Provider-written H4 and D1 series are never served. A provider cannot keep
// a live 4-hour or daily edge fresh — its stamps are plain UTC snapshots — so
// those frames are broker-sourced only: reads exclude provider-written
// records, and the broker re-pull is the fill path for them.
// Board instruments StarTrader does not offer (VIX, US10Y, US13W, OIL, DXY)
// have no broker source at all, so they serve nothing from any provider on
// any timeframe — a clean unavailable state.
export const PROVIDER_EXCLUDED_SYMBOLS = new Set(['VIX', 'US10Y', 'US13W', 'OIL', 'DXY']);

export function isExcludedRecord(timeframe: string, source?: string, symbol?: string): boolean {
  if (symbol && PROVIDER_EXCLUDED_SYMBOLS.has(String(symbol || "").toUpperCase())) {
    return PROVIDER_SOURCES.has(String(source || "").toLowerCase());
  }
  const tf = String(timeframe || "").toUpperCase();
  if (tf !== "H4" && tf !== "D1") return false;
  return PROVIDER_SOURCES.has(String(source || "").toLowerCase());
}

export const tfRank = (tf: string): number => TIMEFRAMES.indexOf(tf);

// Every timeframe above this one, nearest first.
export const framesAbove = (tf: string): string[] =>
  TIMEFRAMES.slice(tfRank(tf) + 1)
    .filter((t) => ANALYSIS_LADDER.includes(t))
    .reverse();

export const framesBelow = (tf: string): string[] =>
  ANALYSIS_LADDER.filter((t) => tfRank(t) < tfRank(tf));

// Rebuild a higher timeframe out of a lower one, so a provider that has no
// native 4-hour series still gives the engine one. Buckets align to the
// timeframe boundary, and a bucket with no volume anywhere stays null.
export function aggregate(candles: Candle[], targetTf: string): Candle[] {
  const ms = tfMs(targetTf);
  const buckets = new Map<number, Candle[]>();
  const order: number[] = [];

  candles.forEach((c) => {
    const key = Math.floor(c.t / ms) * ms;
    if (!buckets.has(key)) {
      buckets.set(key, []);
      order.push(key);
    }
    buckets.get(key)!.push(c);
  });

  return order.map((key) => {
    const group = buckets.get(key)!;
    let hasVolume = false;
    let volume = 0;
    group.forEach((c) => {
      if (c.v != null) {
        hasVolume = true;
        volume += c.v;
      }
    });
    return {
      t: key,
      o: group[0].o,
      h: Math.max(...group.map((c) => c.h)),
      l: Math.min(...group.map((c) => c.l)),
      c: group[group.length - 1].c,
      v: hasVolume ? volume : null,
    };
  });
}