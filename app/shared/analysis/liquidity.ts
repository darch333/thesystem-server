// Liquidity engine.
//
// Where resting liquidity plausibly sits, and whether it has already been taken.
// The system has no order book for FX, so this never claims to know where stop
// orders are: every level is labelled a Liquidity Area, and a level is either a
// TARGET (untouched, price may be drawn to it) or SWEPT (already run).

import type { Candle } from "../market/types.ts";
import type { Swing } from "./structure.ts";

export interface LiquidityLevel {
  id: string;
  kind: "high" | "low";
  price: number;
  index: number;
  time: number;
  source: string; // Equal highs, Previous day high, Session high, …
  touches: number;
  swept: boolean;
  sweptIndex: number | null;
  sweptTime: number | null;
  confirmed: boolean; // price closed back inside after the sweep
  reaction: number; // how far price moved away after the sweep, in ATR
  state: "target" | "swept";
}

const fmt = (n: number, digits: number) => n.toFixed(digits);

// Equal highs and lows: two or more swings sitting within a tolerance of each
// other. The more touches, the more likely the area is watched.
export function findEqualLevels(swings: Swing[], tolerance: number): { kind: "high" | "low"; price: number; touches: number; firstIndex: number; lastIndex: number; time: number }[] {
  const out: { kind: "high" | "low"; price: number; touches: number; firstIndex: number; lastIndex: number; time: number }[] = [];
  (["high", "low"] as const).forEach((kind) => {
    const pool = swings.filter((s) => s.kind === kind);
    const used = new Set<number>();
    pool.forEach((s, i) => {
      if (used.has(i)) return;
      const cluster = [s];
      used.add(i);
      for (let j = i + 1; j < pool.length; j += 1) {
        if (used.has(j)) continue;
        if (Math.abs(pool[j].price - s.price) <= tolerance) {
          cluster.push(pool[j]);
          used.add(j);
        }
      }
      if (cluster.length >= 2) {
        out.push({
          kind,
          price: cluster.reduce((a, c) => a + c.price, 0) / cluster.length,
          touches: cluster.length,
          firstIndex: cluster[0].index,
          lastIndex: cluster[cluster.length - 1].index,
          time: cluster[cluster.length - 1].time,
        });
      }
    });
  });
  return out;
}

// Previous day / previous week extremes, read off the series itself rather than
// assumed — so a chart that is shut at the weekend does not invent a Monday bar.
export function referenceLevels(candles: Candle[]): { source: string; kind: "high" | "low"; price: number; time: number }[] {
  if (candles.length < 4) return [];
  const dayKey = (t: number) => new Date(t).toISOString().slice(0, 10);
  const weekKey = (t: number) => {
    const d = new Date(t);
    const day = (d.getUTCDay() + 6) % 7;
    const thursday = new Date(d.getTime() - day * 86400000 + 3 * 86400000);
    const firstThursday = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 4));
    const week = Math.round((thursday.getTime() - firstThursday.getTime()) / 604800000);
    return `${thursday.getUTCFullYear()}-W${week}`;
  };

  const group = (keyFn: (t: number) => string) => {
    const map = new Map<string, Candle[]>();
    const order: string[] = [];
    candles.forEach((c) => {
      const k = keyFn(c.t);
      if (!map.has(k)) {
        map.set(k, []);
        order.push(k);
      }
      map.get(k)!.push(c);
    });
    return { map, order };
  };

  const out: { source: string; kind: "high" | "low"; price: number; time: number }[] = [];

  const days = group(dayKey);
  if (days.order.length >= 2) {
    const prev = days.map.get(days.order[days.order.length - 2])!;
    const high = prev.reduce((a, c) => (c.h > a.h ? c : a), prev[0]);
    const low = prev.reduce((a, c) => (c.l < a.l ? c : a), prev[0]);
    out.push({ source: "Previous day high", kind: "high", price: high.h, time: high.t });
    out.push({ source: "Previous day low", kind: "low", price: low.l, time: low.t });
  }

  const weeks = group(weekKey);
  if (weeks.order.length >= 2) {
    const prev = weeks.map.get(weeks.order[weeks.order.length - 2])!;
    const high = prev.reduce((a, c) => (c.h > a.h ? c : a), prev[0]);
    const low = prev.reduce((a, c) => (c.l < a.l ? c : a), prev[0]);
    out.push({ source: "Previous week high", kind: "high", price: high.h, time: high.t });
    out.push({ source: "Previous week low", kind: "low", price: low.l, time: low.t });
  }

  return out;
}

// A sweep is a wick through the level with the body back inside — price took
// what was resting there without accepting beyond it. Confirmation is the next
// bar continuing away, which is what separates a sweep from a genuine break.
function assessSweep(candles: Candle[], level: number, kind: "high" | "low", fromIndex: number, atrValue: number) {
  for (let i = Math.max(1, fromIndex + 1); i < candles.length; i += 1) {
    const c = candles[i];
    const pierced = kind === "high" ? c.h > level : c.l < level;
    if (!pierced) continue;
    const closedBack = kind === "high" ? c.c < level : c.c > level;
    if (!closedBack) return { swept: false, index: i, confirmed: false, reaction: 0 };

    const next = candles[i + 1];
    const confirmed = next ? (kind === "high" ? next.c < level : next.c > level) : false;
    let reaction = 0;
    for (let j = i + 1; j < Math.min(candles.length, i + 8); j += 1) {
      reaction = Math.max(reaction, kind === "high" ? level - candles[j].c : candles[j].c - level);
    }
    return { swept: true, index: i, confirmed, reaction: atrValue > 0 ? reaction / atrValue : 0 };
  }
  return { swept: false, index: null, confirmed: false, reaction: 0 };
}

export function detectLiquidity(
  candles: Candle[],
  swings: Swing[],
  atrValue: number,
  digits: number,
  sessionLevels: { source: string; kind: "high" | "low"; price: number; time: number; index: number }[] = [],
): LiquidityLevel[] {
  const tolerance = atrValue * 0.15;
  const out: LiquidityLevel[] = [];

  findEqualLevels(swings, tolerance).forEach((e, i) => {
    out.push({
      id: `eq-${e.kind}-${i}`,
      kind: e.kind,
      price: e.price,
      index: e.lastIndex,
      time: e.time,
      source: e.kind === "high" ? `Equal highs ×${e.touches}` : `Equal lows ×${e.touches}`,
      touches: e.touches,
      swept: false,
      sweptIndex: null,
      sweptTime: null,
      confirmed: false,
      reaction: 0,
      state: "target",
    });
  });

  referenceLevels(candles).forEach((r, i) => {
    out.push({
      id: `ref-${r.kind}-${i}`,
      kind: r.kind,
      price: r.price,
      index: 0,
      time: r.time,
      source: r.source,
      touches: 1,
      swept: false,
      sweptIndex: null,
      sweptTime: null,
      confirmed: false,
      reaction: 0,
      state: "target",
    });
  });

  sessionLevels.forEach((s, i) => {
    out.push({
      id: `ses-${s.kind}-${i}`,
      kind: s.kind,
      price: s.price,
      index: s.index,
      time: s.time,
      source: s.source,
      touches: 1,
      swept: false,
      sweptIndex: null,
      sweptTime: null,
      confirmed: false,
      reaction: 0,
      state: "target",
    });
  });

  // Major swing extremes, which are the levels a desk actually watches.
  const highs = swings.filter((s) => s.kind === "high").slice(-3);
  const lows = swings.filter((s) => s.kind === "low").slice(-3);
  highs.forEach((s, i) =>
    out.push({ id: `sw-h-${i}`, kind: "high", price: s.price, index: s.index, time: s.time, source: "Major swing high", touches: 1, swept: false, sweptIndex: null, sweptTime: null, confirmed: false, reaction: 0, state: "target" }),
  );
  lows.forEach((s, i) =>
    out.push({ id: `sw-l-${i}`, kind: "low", price: s.price, index: s.index, time: s.time, source: "Major swing low", touches: 1, swept: false, sweptIndex: null, sweptTime: null, confirmed: false, reaction: 0, state: "target" }),
  );

  // Merge levels sitting on top of each other so the board is not flooded with
  // near-identical lines, then resolve each one's sweep state.
  const merged: LiquidityLevel[] = [];
  out.forEach((l) => {
    const twin = merged.find((m) => m.kind === l.kind && Math.abs(m.price - l.price) <= tolerance);
    if (twin) {
      twin.touches += l.touches;
      if (l.index > twin.index) {
        twin.index = l.index;
        twin.time = l.time;
      }
      if (!twin.source.includes(l.source)) twin.source = `${twin.source} · ${l.source}`;
      return;
    }
    merged.push({ ...l });
  });

  return merged
    .map((l) => {
      const s = assessSweep(candles, l.price, l.kind, l.index, atrValue);
      return {
        ...l,
        price: Number(fmt(l.price, digits)),
        swept: s.swept,
        sweptIndex: s.index,
        sweptTime: s.index != null ? candles[s.index].t : null,
        confirmed: s.confirmed,
        reaction: Number(s.reaction.toFixed(2)),
        state: s.swept ? ("swept" as const) : ("target" as const),
      };
    })
    .sort((a, b) => b.touches - a.touches);
}

// The nearest untouched liquidity in each direction — what a trade would be
// playing for.
export function liquidityTargets(levels: LiquidityLevel[], price: number, limit = 4) {
  const above = levels
    .filter((l) => l.state === "target" && l.kind === "high" && l.price > price)
    .sort((a, b) => a.price - b.price)
    .slice(0, limit);
  const below = levels
    .filter((l) => l.state === "target" && l.kind === "low" && l.price < price)
    .sort((a, b) => b.price - a.price)
    .slice(0, limit);
  return { above, below };
}