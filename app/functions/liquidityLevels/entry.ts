// Tracked liquidity levels: the swing highs and lows the sweeps scanner draws.
//
// A level is "resting" while price has not taken it out (drawn red), and
// "swept" once the wick has run it and closed back inside — or price has closed
// clean through it (drawn green). A swept level is kept for one week after the
// sweep, then removed from the store, so the chart never accumulates history
// forever.
//
// The level states are tracked per level in the app's own store, so a sweep
// that happened before the chart's visible window still shows as green, and a
// level keeps its swept state however often the detector re-runs. Detection
// mirrors the chart's own sweep rules: a swing must stand out from three
// candles either side, and a wick must clear the level by a real distance.

import { createClientFromRequest } from 'npm:@base44/sdk@0.8.54';
import { loadStored } from "../../shared/market/feed.ts";

const PIVOT = 3; // candles either side that must stay under a swing high / over a swing low
const MIN_PENETRATION = 0.15; // how far past the level the wick must reach, in average ranges
const MAX_BARS = 3000; // detection depth per run
const MAX_PER_KIND = 40; // resting and swept levels kept per kind
const KEEP_SWEPT_MS = 7 * 86400000; // a swept level lives one week, then is removed

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    const symbol = String(body?.symbol || '').toUpperCase().trim();
    const timeframe = String(body?.timeframe || '').toUpperCase().trim();
    if (!symbol || !timeframe) {
      return Response.json({ error: 'symbol and timeframe are required' }, { status: 400 });
    }

    const all = await loadStored(base44, symbol, timeframe);
    if (all.length < 24) {
      return Response.json({ ok: true, symbol, timeframe, levels: [], note: 'not enough stored history yet' });
    }
    const candles = all.slice(-MAX_BARS);
    const last = candles.length - 1;

    // Average true range over the tail — the same yardstick the chart's own
    // detectors measure with.
    let atrSum = 0;
    let atrN = 0;
    for (let i = Math.max(1, last - 99); i <= last; i += 1) {
      const prev = candles[i - 1];
      atrSum += Math.max(candles[i].h - candles[i].l, Math.abs(candles[i].h - prev.c), Math.abs(candles[i].l - prev.c));
      atrN += 1;
    }
    const atr = atrN ? atrSum / atrN : 0;
    if (!(atr > 0)) return Response.json({ ok: true, symbol, timeframe, levels: [] });
    const floor = atr * MIN_PENETRATION;

    const found: any[] = [];
    for (let i = PIVOT; i <= last - PIVOT; i += 1) {
      const c = candles[i];
      let isHigh = true;
      let isLow = true;
      for (let k = 1; k <= PIVOT; k += 1) {
        if (candles[i - k].h >= c.h || candles[i + k].h > c.h) isHigh = false;
        if (candles[i - k].l <= c.l || candles[i + k].l < c.l) isLow = false;
      }

      for (const kind of [isHigh ? 'high' : null, isLow ? 'low' : null]) {
        if (!kind) continue;
        const level = kind === 'high' ? c.h : c.l;
        const keyLevel = Math.round(level * 1e6) / 1e6;
        const key = `${symbol}:${timeframe}:${kind}:${keyLevel}`;

        let status = 'resting';
        let sweptAtMs: number | null = null;
        let sweptBarMs: number | null = null;
        let reason: string | null = null;
        for (let j = i + PIVOT + 1; j <= last; j += 1) {
          const k = candles[j];
          if (kind === 'high') {
            if (k.c > level) { status = 'swept'; sweptAtMs = k.t; sweptBarMs = k.t; reason = 'break'; break; }
            if (k.h >= level + floor) { status = 'swept'; sweptAtMs = k.t; sweptBarMs = k.t; reason = 'wick'; break; }
          } else {
            if (k.c < level) { status = 'swept'; sweptAtMs = k.t; sweptBarMs = k.t; reason = 'break'; break; }
            if (k.l <= level - floor) { status = 'swept'; sweptAtMs = k.t; sweptBarMs = k.t; reason = 'wick'; break; }
          }
        }
        found.push({ key, kind, price: level, pivot_time_ms: c.t, status, swept_at_ms: sweptAtMs, swept_bar_ms: sweptBarMs, swept_reason: reason });
      }
    }

    // Newest swing first, one record per price — two swings at the same level
    // are one level, and the newer read of it wins.
    found.sort((a, b) => b.pivot_time_ms - a.pivot_time_ms);
    const byKey = new Map<string, any>();
    for (const f of found) {
      if (byKey.has(f.key)) continue;
      byKey.set(f.key, f);
    }

    const now = Date.now();
    const resting: any[] = [];
    const swept: any[] = [];
    byKey.forEach((f) => {
      if (f.status === 'swept') {
        if (f.swept_at_ms != null && now - f.swept_at_ms <= KEEP_SWEPT_MS) swept.push(f);
      } else {
        resting.push(f);
      }
    });
    const pick = (list: any[]) => list.sort((a, b) => b.pivot_time_ms - a.pivot_time_ms).slice(0, MAX_PER_KIND);
    const keep = [...pick(resting), ...pick(swept)];

    // A level already marked swept keeps its original sweep time — a re-run
    // that sees only the newer window can never move the week's clock.
    const existingRes = await base44.asServiceRole.entities.LiquidityLevel.filter(
      { symbol, timeframe },
      { limit: 500, fields: ['key', 'status', 'swept_at_ms'] },
    );
    const existing = new Map<string, any>((existingRes?.items || []).map((r: any) => [r.key, r]));

    const rows = keep.map((f) => {
      const prior = existing.get(f.key);
      const sweptAtMs = prior?.status === 'swept' ? (prior.swept_at_ms ?? f.swept_at_ms) : f.swept_at_ms;
      return {
        key: f.key,
        symbol,
        timeframe,
        kind: f.kind,
        price: f.price,
        pivot_time_ms: f.pivot_time_ms,
        status: f.status,
        swept_at_ms: sweptAtMs,
        swept_bar_ms: f.swept_bar_ms,
        swept_reason: f.swept_reason,
      };
    });
    if (rows.length) {
      await base44.asServiceRole.entities.LiquidityLevel.upsert(rows, { key: 'key' });
    }

    // Retention: swept levels leave the store a week after the sweep.
    const cutoff = now - KEEP_SWEPT_MS;
    try {
      await base44.asServiceRole.entities.LiquidityLevel.deleteMany({
        symbol,
        timeframe,
        status: 'swept',
        swept_at_ms: { $lt: cutoff },
      });
    } catch {
      // Retention is best-effort — the chart fades and drops expired levels on
      // its own read, so a skipped delete never leaves anything stale on screen.
    }

    const levels = rows.map((r: any) => ({
      key: r.key,
      kind: r.kind,
      price: r.price,
      status: r.status,
      pivot_time_ms: r.pivot_time_ms,
      swept_at_ms: r.swept_at_ms ?? null,
    }));
    return Response.json({ ok: true, symbol, timeframe, count: levels.length, levels });
  } catch (error: any) {
    return Response.json({ error: String(error?.message || error).slice(0, 300) }, { status: 500 });
  }
}