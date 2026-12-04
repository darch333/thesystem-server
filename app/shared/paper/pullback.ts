// The owner's second gold strategy, tracked on paper only.
//
// M5 trend pullback, at entry only. The bias comes from the M15 50-period
// average, the entry zone from the M5 20-period average or session VWAP, and a
// setup exists only once an M5 candle has closed back in the trend direction at
// or from inside that zone. The entry is that closing price — never a price the
// market has merely approached.
//
// Nothing in here publishes, places, copies or draws anything. It returns terms
// and outcomes; the caller decides what to do with them.

import type { Candle } from "../market/types.ts";
import { sma, atr } from "../analysis/indicators.ts";
import { tfMs } from "../market/timeframes.ts";
import { digitsFor } from "../scanner/config.ts";

export const STRATEGY_KEY = "xau_m5_pullback";
export const STRATEGY_NAME = "XAU M5 pullback";
export const SYMBOL = "XAUUSD";

// Every number the strategy uses, in one place.
export const RULES = {
  bias_tf: "M15",
  entry_tf: "M5",
  bias_sma_period: 50,
  zone_sma_period: 20,
  atr_period: 14,
  zone_band_atr: 0.3,
  stop_atr_multiple: 1.2,
  take_profit_r: 1.5,
  min_rr: 1.5,
  // A stop wider than this multiple of ATR 14 is treated as unreasonable.
  max_risk_atr: 2,
  // The bars whose lowest low (or highest high) is the pullback's swing.
  swing_lookback: 10,
  time_stop_min: 90,
  max_per_window: 3,
  cooldown_min: 30,
  // The spread filter: the live gold spread is compared with the desk's stated
  // typical gold spread (the COSTS assumption) and a setup is skipped above this
  // multiple of it.
  spread_multiple: 1.5,
  // UTC windows, contiguous: the London window runs into the New York window, so
  // their overlap is covered. The Asian session and everything outside is silent.
  windows: [
    { key: "london", label: "London", start_hour: 7, end_hour: 12 },
    { key: "newyork", label: "New York", start_hour: 12, end_hour: 16.5 },
  ],
};

export const digits = digitsFor(SYMBOL);
export const round = (n: any, dp = digits) =>
  Number.isFinite(Number(n)) ? Number(Number(n).toFixed(dp)) : null;

export interface SessionWindow {
  key: string;
  label: string;
  day: string;
  window_key: string;
  start_ms: number;
}

// Which trading window an instant falls in, in UTC. Null means silent.
export function windowOf(ts: number): SessionWindow | null {
  const d = new Date(ts);
  const minutes = d.getUTCHours() * 60 + d.getUTCMinutes();
  const day = d.toISOString().slice(0, 10);
  const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  for (const w of RULES.windows) {
    if (minutes >= w.start_hour * 60 && minutes < w.end_hour * 60) {
      return {
        key: w.key,
        label: `${w.label} window`,
        day,
        window_key: `${day}:${w.key}`,
        start_ms: midnight + w.start_hour * 3600000,
      };
    }
  }
  return null;
}

// ── Prepared frames ────────────────────────────────────────────────────────
// The averages are computed once for the whole series, so a live read and a
// replay read the same numbers bar for bar.
export interface Prepared {
  m5: Candle[];
  m15: Candle[];
  m15Sma: (number | null)[];
  m5Sma: (number | null)[];
  m5Atr: (number | null)[];
}

export function prepare(m5: Candle[], m15: Candle[]): Prepared {
  return {
    m5,
    m15,
    m15Sma: sma(m15.map((c) => c.c), RULES.bias_sma_period),
    m5Sma: sma(m5.map((c) => c.c), RULES.zone_sma_period),
    m5Atr: atr(m5, RULES.atr_period),
  };
}

// The last bar of a frame that has finished forming by an instant.
export function closedIndexAt(candles: Candle[], timeframe: string, closeMs: number): number {
  const ms = tfMs(timeframe);
  for (let k = candles.length - 1; k >= 0; k -= 1) if (candles[k].t + ms <= closeMs) return k;
  return -1;
}

// Session VWAP: the volume-weighted typical price from this window's own open.
function vwapAt(m5: Candle[], index: number, startMs: number): number | null {
  let pv = 0;
  let vol = 0;
  for (let k = index; k >= 0; k -= 1) {
    const c = m5[k];
    if (c.t < startMs) break;
    const v = Number.isFinite(c.v as number) && (c.v as number) > 0 ? (c.v as number) : 1;
    const typical = (c.h + c.l + c.c) / 3;
    pv += typical * v;
    vol += v;
  }
  return vol > 0 ? pv / vol : null;
}

export interface Bias {
  dir: "up" | "down" | null;
  reason: string;
  sma: number | null;
  slope: number | null;
  bar_ms: number | null;
}

// The M15 read: close above a rising 50-period average is up, below a falling
// one is down, and anything else has no bias.
export function biasAt(p: Prepared, atMs: number): Bias {
  const k = closedIndexAt(p.m15, RULES.bias_tf, atMs);
  if (k < RULES.bias_sma_period) {
    return { dir: null, reason: "Not enough closed M15 history for the 50-period average", sma: null, slope: null, bar_ms: null };
  }
  const now = p.m15Sma[k];
  const prev = p.m15Sma[k - 1];
  if (now == null || prev == null) {
    return { dir: null, reason: "The M15 average is still warming up", sma: null, slope: null, bar_ms: null };
  }
  const close = p.m15[k].c;
  const slope = now - prev;
  if (close > now && slope > 0) return { dir: "up", reason: "The M15 close is above a rising 50-period average", sma: now, slope, bar_ms: p.m15[k].t };
  if (close < now && slope < 0) return { dir: "down", reason: "The M15 close is below a falling 50-period average", sma: now, slope, bar_ms: p.m15[k].t };
  return { dir: null, reason: "The M15 is flat or mixed — no bias, no trade", sma: now, slope, bar_ms: p.m15[k].t };
}

export interface Setup {
  direction: "buy" | "sell";
  candle_time: number;
  entry_price: number;
  stop_price: number;
  target_price: number;
  risk_distance: number;
  rr: number;
  stop_source: "swing" | "atr";
  swing_extreme: number;
  atr_m5: number;
  zone_kind: "sma20" | "vwap";
  zone_level: number;
  zone_low: number;
  zone_high: number;
  m15_sma50: number;
  m15_bias: "up" | "down";
  session_key: string;
  session_label: string;
  window_key: string;
}

export type Verdict = { ok: true; setup: Setup } | { ok: false; reason: string };

// The whole decision at one M5 bar. Nothing outside the rules can make it fire.
export function evaluateAt(p: Prepared, index: number): Verdict {
  const bar = p.m5[index];
  if (!bar) return { ok: false, reason: "No M5 bar to read" };
  if (index < RULES.zone_sma_period + 2) return { ok: false, reason: "Not enough M5 history yet" };

  const closeMs = bar.t + tfMs(RULES.entry_tf);
  const win = windowOf(closeMs);
  if (!win) return { ok: false, reason: "Outside the London and New York windows" };

  const bias = biasAt(p, closeMs);
  if (!bias.dir) return { ok: false, reason: bias.reason };

  const sma20 = p.m5Sma[index];
  const atr14 = p.m5Atr[index];
  if (sma20 == null || atr14 == null) return { ok: false, reason: "The M5 averages are still warming up" };

  const long = bias.dir === "up";
  const band = RULES.zone_band_atr * atr14;
  const vwap = vwapAt(p.m5, index, win.start_ms);

  const levels: { kind: "sma20" | "vwap"; level: number }[] = [{ kind: "sma20", level: sma20 }];
  if (vwap != null) levels.push({ kind: "vwap", level: vwap });

  // A level counts only when this candle actually reached its band.
  const reached = levels.filter((l) => (long ? bar.l <= l.level + band : bar.h >= l.level - band));
  if (!reached.length) {
    return { ok: false, reason: long ? "Price has not pulled back into the M5 zone" : "Price has not pulled back up into the M5 zone" };
  }
  const extreme = long ? bar.l : bar.h;
  const zone = reached.reduce((a, b) => (Math.abs(extreme - b.level) < Math.abs(extreme - a.level) ? b : a));

  // The confirming close: an M5 candle that dried into the zone and closed back
  // in the trend direction.
  if (long) {
    if (!(bar.c > bar.o)) return { ok: false, reason: "The candle at the zone was not bullish — no confirming close" };
    if (!(bar.c >= zone.level)) return { ok: false, reason: "The candle did not close back above the zone" };
  } else {
    if (!(bar.c < bar.o)) return { ok: false, reason: "The candle at the zone was not bearish — no confirming close" };
    if (!(bar.c <= zone.level)) return { ok: false, reason: "The candle did not close back below the zone" };
  }

  // The stop: beyond the pullback's swing or 1.2 x ATR 14, whichever is farther.
  const from = Math.max(0, index - (RULES.swing_lookback - 1));
  const swing = long
    ? Math.min(...p.m5.slice(from, index + 1).map((c) => c.l))
    : Math.max(...p.m5.slice(from, index + 1).map((c) => c.h));

  const entry = bar.c;
  const atrDistance = RULES.stop_atr_multiple * atr14;
  const swingDistance = long ? entry - swing : swing - entry;
  const risk = Math.max(atrDistance, swingDistance);
  const stopSource = swingDistance >= atrDistance ? "swing" : "atr";

  if (!(risk > 0)) return { ok: false, reason: "The stop would sit on the entry price" };
  if (risk > RULES.max_risk_atr * atr14) {
    return { ok: false, reason: `The stop would be ${(risk / atr14).toFixed(1)}x ATR wide, wider than the ${RULES.max_risk_atr}x limit` };
  }

  const target = long ? entry + RULES.take_profit_r * risk : entry - RULES.take_profit_r * risk;
  const rr = Number((Math.abs(target - entry) / risk).toFixed(2));
  if (rr < RULES.min_rr) return { ok: false, reason: `The reward would be ${rr}R, under the ${RULES.min_rr}R minimum` };

  return {
    ok: true,
    setup: {
      direction: long ? "buy" : "sell",
      candle_time: bar.t,
      entry_price: round(entry) as number,
      stop_price: round(long ? entry - risk : entry + risk) as number,
      target_price: round(target) as number,
      risk_distance: round(risk) as number,
      rr,
      stop_source: stopSource as "swing" | "atr",
      swing_extreme: round(swing) as number,
      atr_m5: round(atr14) as number,
      zone_kind: zone.kind,
      zone_level: round(zone.level) as number,
      zone_low: round(zone.level - band) as number,
      zone_high: round(zone.level + band) as number,
      m15_sma50: round(bias.sma) as number,
      m15_bias: bias.dir,
      session_key: win.key,
      session_label: win.label,
      window_key: win.window_key,
    },
  };
}

// ── Spam control ───────────────────────────────────────────────────────────
export interface PriorSignal {
  direction: string;
  opened_ms: number;
  window_key: string;
  status: string;
}

// Why a setup that passed every rule is still not taken. Null means it is.
export function gate(prior: PriorSignal[], setup: Setup, atMs: number): string | null {
  if (prior.some((p) => p.status === "active")) return "A paper signal from this strategy is still open";
  const inWindow = prior.filter((p) => p.window_key === setup.window_key).length;
  if (inWindow >= RULES.max_per_window) {
    return `Already ${inWindow} signals in this window (the cap is ${RULES.max_per_window})`;
  }
  const same = prior
    .filter((p) => p.direction === setup.direction)
    .sort((a, b) => b.opened_ms - a.opened_ms)[0];
  if (same && atMs - same.opened_ms < RULES.cooldown_min * 60000) {
    const mins = Math.round((atMs - same.opened_ms) / 60000);
    return `${RULES.cooldown_min}-minute cooldown on ${setup.direction} (last was ${mins} min ago)`;
  }
  return null;
}

// ── Forward tracking ───────────────────────────────────────────────────────
export interface Outcome {
  status: "active" | "won" | "lost" | "time_stop";
  exit_price: number;
  r: number;
  bars: number;
  best_r: number;
  worst_r: number;
  closed_ms: number | null;
  note: string;
}

// Follow one paper signal through the M5 bars that closed after its entry bar:
// the stop first (a bar that took both is never flattered), then the target,
// then the 90-minute time stop at the market.
export function follow(
  entry: number,
  stop: number,
  target: number,
  direction: "buy" | "sell",
  candleTime: number,
  m5: Candle[],
  now: number,
): Outcome {
  const long = direction === "buy";
  const risk = Math.abs(entry - stop);
  const barMs = tfMs(RULES.entry_tf);
  const deadline = candleTime + RULES.time_stop_min * 60000;
  const until = Math.min(deadline, now);
  let best = 0;
  let worst = 0;
  let last = entry;
  let bars = 0;

  if (risk > 0) {
    for (const c of m5) {
      if (c.t <= candleTime) continue;
      const closedAt = c.t + barMs;
      if (closedAt > until) break;
      bars += 1;
      last = c.c;
      best = Math.max(best, (long ? c.h - entry : entry - c.l) / risk);
      worst = Math.min(worst, (long ? c.l - entry : entry - c.h) / risk);
      const stopped = long ? c.l <= stop : c.h >= stop;
      if (stopped) {
        return { status: "lost", exit_price: round(stop) as number, r: -1, bars, best_r: round(best) as number, worst_r: round(worst) as number, closed_ms: closedAt, note: `Stopped out at ${stop}` };
      }
      const hit = long ? c.h >= target : c.l <= target;
      if (hit) {
        return { status: "won", exit_price: round(target) as number, r: round((long ? target - entry : entry - target) / risk) as number, bars, best_r: round(best) as number, worst_r: round(worst) as number, closed_ms: closedAt, note: `Target hit at ${target}` };
      }
    }
  }

  const mark = risk > 0 ? (long ? last - entry : entry - last) / risk : 0;
  if (now >= deadline) {
    return { status: "time_stop", exit_price: round(last) as number, r: round(mark) as number, bars, best_r: round(best) as number, worst_r: round(worst) as number, closed_ms: deadline, note: `Time stop after ${RULES.time_stop_min} minutes at ${last}` };
  }
  return { status: "active", exit_price: round(last) as number, r: round(mark) as number, bars, best_r: round(best) as number, worst_r: round(worst) as number, closed_ms: null, note: `Open — ${mark.toFixed(2)}R` };
}

// The strategy's own tally. Nothing here touches any existing scanner stat.
export function summarise(rows: any[]) {
  const won = rows.filter((r) => r.status === "won");
  const lost = rows.filter((r) => r.status === "lost");
  const timed = rows.filter((r) => r.status === "time_stop");
  const open = rows.filter((r) => r.status === "active");
  const settled = [...won, ...lost, ...timed];
  const sum = settled.reduce((a, r) => a + (Number(r.r_multiple) || 0), 0);
  return {
    count: rows.length,
    won: won.length,
    lost: lost.length,
    time_stop: timed.length,
    open: open.length,
    settled: settled.length,
    hit_rate: settled.length ? Number(((won.length / settled.length) * 100).toFixed(1)) : null,
    avg_r: settled.length ? Number((sum / settled.length).toFixed(2)) : null,
    total_r: settled.length ? Number(sum.toFixed(2)) : 0,
  };
}