// Technical indicators, calculated from the system's own stored candles.
//
// Nothing here calls an indicator API — every value is derived locally, which
// is what keeps the engine free and auditable. Functions return a full series
// (null during warm-up) so callers can read history as well as the latest value.

import type { Candle } from "../market/types.ts";

export const closes = (candles: Candle[]): number[] => candles.map((c) => c.c);

export const lastVal = (arr: (number | null)[]): number | null => {
  for (let i = arr.length - 1; i >= 0; i -= 1) if (arr[i] != null) return arr[i];
  return null;
};

export function sma(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

export function ema(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let prev = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  out[period - 1] = prev;
  for (let i = period; i < values.length; i += 1) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

export function rsi(values: number[], period = 14): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  if (values.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i += 1) {
    const d = values[i] - values[i - 1];
    if (d >= 0) gain += d;
    else loss -= d;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < values.length; i += 1) {
    const d = values[i] - values[i - 1];
    avgGain = (avgGain * (period - 1) + Math.max(0, d)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(0, -d)) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

export function macd(values: number[], fast = 12, slow = 26, signalPeriod = 9) {
  const fastE = ema(values, fast);
  const slowE = ema(values, slow);
  const line: number[] = [];
  const idx: number[] = [];
  for (let i = 0; i < values.length; i += 1) {
    if (fastE[i] != null && slowE[i] != null) {
      line.push((fastE[i] as number) - (slowE[i] as number));
      idx.push(i);
    }
  }
  const sig = ema(line, signalPeriod);
  const out = new Array(values.length).fill(null) as (number | null)[];
  const sigOut = new Array(values.length).fill(null) as (number | null)[];
  const hist = new Array(values.length).fill(null) as (number | null)[];
  idx.forEach((i, k) => {
    out[i] = line[k];
    sigOut[i] = sig[k];
    if (sig[k] != null) hist[i] = line[k] - (sig[k] as number);
  });
  return { macd: out, signal: sigOut, hist };
}

export function trueRange(candles: Candle[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < candles.length; i += 1) {
    if (i === 0) {
      out.push(candles[i].h - candles[i].l);
      continue;
    }
    const prev = candles[i - 1].c;
    out.push(Math.max(candles[i].h - candles[i].l, Math.abs(candles[i].h - prev), Math.abs(candles[i].l - prev)));
  }
  return out;
}

export function atr(candles: Candle[], period = 14): (number | null)[] {
  const tr = trueRange(candles);
  const out: (number | null)[] = new Array(candles.length).fill(null);
  if (tr.length < period) return out;
  let prev = tr.slice(0, period).reduce((a, b) => a + b, 0) / period;
  out[period - 1] = prev;
  for (let i = period; i < tr.length; i += 1) {
    prev = (prev * (period - 1) + tr[i]) / period;
    out[i] = prev;
  }
  return out;
}

export function stddev(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  for (let i = period - 1; i < values.length; i += 1) {
    const win = values.slice(i - period + 1, i + 1);
    const mean = win.reduce((a, b) => a + b, 0) / period;
    const varr = win.reduce((a, b) => a + (b - mean) ** 2, 0) / period;
    out[i] = Math.sqrt(varr);
  }
  return out;
}

export function bollinger(values: number[], period = 20, mult = 2) {
  const mid = sma(values, period);
  const sd = stddev(values, period);
  const width: (number | null)[] = new Array(values.length).fill(null);
  const upper: (number | null)[] = new Array(values.length).fill(null);
  const lower: (number | null)[] = new Array(values.length).fill(null);
  for (let i = 0; i < values.length; i += 1) {
    if (mid[i] == null || sd[i] == null) continue;
    upper[i] = (mid[i] as number) + mult * (sd[i] as number);
    lower[i] = (mid[i] as number) - mult * (sd[i] as number);
    width[i] = (mid[i] as number) === 0 ? 0 : ((upper[i] as number) - (lower[i] as number)) / (mid[i] as number);
  }
  return { mid, upper, lower, width };
}

export function stochastic(candles: Candle[], period = 14, smooth = 3) {
  const kRaw: (number | null)[] = new Array(candles.length).fill(null);
  for (let i = period - 1; i < candles.length; i += 1) {
    const win = candles.slice(i - period + 1, i + 1);
    const hi = Math.max(...win.map((c) => c.h));
    const lo = Math.min(...win.map((c) => c.l));
    kRaw[i] = hi === lo ? 50 : ((candles[i].c - lo) / (hi - lo)) * 100;
  }
  const filled = kRaw.map((v) => v ?? 0);
  const d = sma(filled, smooth);
  return { k: kRaw, d: kRaw.map((v, i) => (v == null ? null : d[i])) };
}

export function adx(candles: Candle[], period = 14) {
  const n = candles.length;
  const plusDM: number[] = new Array(n).fill(0);
  const minusDM: number[] = new Array(n).fill(0);
  for (let i = 1; i < n; i += 1) {
    const up = candles[i].h - candles[i - 1].h;
    const down = candles[i - 1].l - candles[i].l;
    plusDM[i] = up > down && up > 0 ? up : 0;
    minusDM[i] = down > up && down > 0 ? down : 0;
  }
  const tr = trueRange(candles);
  const smooth = (arr: number[]): (number | null)[] => {
    const out: (number | null)[] = new Array(n).fill(null);
    if (n <= period) return out;
    let prev = arr.slice(1, period + 1).reduce((a, b) => a + b, 0);
    out[period] = prev;
    for (let i = period + 1; i < n; i += 1) {
      prev = prev - prev / period + arr[i];
      out[i] = prev;
    }
    return out;
  };
  const trS = smooth(tr);
  const pS = smooth(plusDM);
  const mS = smooth(minusDM);
  const plusDI: (number | null)[] = new Array(n).fill(null);
  const minusDI: (number | null)[] = new Array(n).fill(null);
  const dx: (number | null)[] = new Array(n).fill(null);
  for (let i = 0; i < n; i += 1) {
    if (trS[i] == null || !trS[i]) continue;
    plusDI[i] = ((pS[i] as number) / (trS[i] as number)) * 100;
    minusDI[i] = ((mS[i] as number) / (trS[i] as number)) * 100;
    const sum = (plusDI[i] as number) + (minusDI[i] as number);
    dx[i] = sum === 0 ? 0 : (Math.abs((plusDI[i] as number) - (minusDI[i] as number)) / sum) * 100;
  }
  const dxFilled = dx.map((v) => v ?? 0);
  const adxLine = ema(dxFilled, period);
  return { adx: adxLine, plusDI, minusDI };
}

export function momentum(values: number[], period = 10): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  for (let i = period; i < values.length; i += 1) out[i] = values[i] - values[i - period];
  return out;
}

// Where a value sits within its own history, 0-1. Used to judge whether
// volatility is unusually high or low for this instrument rather than against
// an absolute number that would mean something different on gold than on EURUSD.
export function percentileRank(values: (number | null)[], lookback = 200): number | null {
  const clean = values.filter((v): v is number => v != null);
  if (clean.length < 20) return null;
  const win = clean.slice(-lookback);
  const current = win[win.length - 1];
  const below = win.filter((v) => v <= current).length;
  return below / win.length;
}

// The average range of the last `window` candles — the engine's yardstick for
// "big" and "small" on whichever instrument it is looking at.
export function averageRange(candles: Candle[], window = 60): number {
  const slice = candles.slice(-window);
  if (!slice.length) return 0;
  return slice.reduce((a, c) => a + (c.h - c.l), 0) / slice.length;
}