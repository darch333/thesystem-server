// The paper pass: read the stored gold candles, decide at the last closed M5
// bars, log what qualifies, and follow every open paper signal to its outcome.
//
// Two modes share one pipeline:
//   livePass   — decides at the last few closed M5 bars and writes the ledger.
//   replayPass — walks the stored history read-only and writes nothing at all.
//
// Nothing here publishes, places, copies or draws anything, and nothing here
// touches the scanner's own signals, setups, stats or records. Every row it
// writes goes into PaperPullback under this strategy's own key.

import { readStoredSeries } from "../market/readSeries.ts";
import { tfMs } from "../market/timeframes.ts";
import type { Candle } from "../market/types.ts";
import { costsFor } from "../scanner/config.ts";
import {
  RULES,
  STRATEGY_KEY,
  STRATEGY_NAME,
  SYMBOL,
  digits,
  round,
  prepare,
  evaluateAt,
  gate,
  follow,
  summarise,
  windowOf,
} from "./pullback.ts";
import type { PriorSignal, Setup } from "./pullback.ts";

const ENTRY_TF = RULES.entry_tf;
const BAR_MS = tfMs(ENTRY_TF);

export interface Frames {
  m5: Candle[];
  m15: Candle[];
}

// The stored read the strategy runs on. Gold only, never another instrument.
export async function readFrames(base44: any): Promise<Frames> {
  const [m5, m15] = await Promise.all([
    readStoredSeries(base44, SYMBOL, RULES.entry_tf, { limitBars: 1500 }),
    readStoredSeries(base44, SYMBOL, RULES.bias_tf, { limitBars: 800 }),
  ]);
  return { m5: m5.candles, m15: m15.candles };
}

// The last bar of a series that has finished forming by an instant.
function lastClosedIndex(candles: Candle[], now: number): number {
  let i = candles.length - 1;
  while (i > 0 && candles[i].t + BAR_MS > now) i -= 1;
  return i;
}

// The spread filter's two numbers. The typical spread is the desk's stated gold
// assumption (there is no published live spread on the free feed); the current
// spread is the broker quote the desk already caches, and only while it is
// fresh — otherwise the assumption stands in for it.
export async function spreadState(base44: any, now: number) {
  const typical = costsFor(SYMBOL).spread;
  const limit = Number((typical * RULES.spread_multiple).toFixed(digits));
  let spread = typical;
  let source = "assumed";
  try {
    const res = await base44.asServiceRole.entities.QuoteCache.filter(
      { symbol: SYMBOL },
      { limit: 1, sort: "-synced_at" },
    );
    const q = (res?.items ?? [])[0];
    const fresh = q && now - Number(q.synced_at || 0) < 180000;
    if (fresh && Number.isFinite(q.bid) && Number.isFinite(q.ask) && Number(q.ask) > Number(q.bid)) {
      spread = Number((Number(q.ask) - Number(q.bid)).toFixed(digits));
      source = "live quote";
    }
  } catch {
    // No cached quote: the assumption stands.
  }
  return { spread, typical, limit, source, blocked: spread > limit };
}

const iso = (ms: number) => new Date(ms).toISOString();

// A window edge as HH:MM, so a half-hour edge reads correctly.
const clock = (hours: number) =>
  `${String(Math.floor(hours)).padStart(2, "0")}:${String(Math.round((hours % 1) * 60)).padStart(2, "0")}`;

// The rules, as they were applied, so the owner can see the numbers in the
// function's own response and the panel without reading code.
export function rulesUsed() {
  return {
    strategy: STRATEGY_NAME,
    strategy_key: STRATEGY_KEY,
    symbol: SYMBOL,
    direction: `M15 close vs its ${RULES.bias_sma_period}-period average, and that average's slope`,
    entry_zone: `M5 ${RULES.zone_sma_period}-period average or session VWAP, band ${RULES.zone_band_atr} x ATR ${RULES.atr_period} either side`,
    trigger: "a closed M5 candle that reached the zone and closed back in the trend direction; entry is that close",
    stop: `beyond the ${RULES.swing_lookback}-bar pullback swing or ${RULES.stop_atr_multiple} x ATR ${RULES.atr_period}, whichever is farther`,
    target: `${RULES.take_profit_r} x risk`,
    reject_wide_stop: `risk wider than ${RULES.max_risk_atr} x ATR ${RULES.atr_period}`,
    min_rr: RULES.min_rr,
    time_stop_min: RULES.time_stop_min,
    windows_utc: RULES.windows.map((w) => `${w.label} ${clock(w.start_hour)}-${clock(w.end_hour)} UTC`),
    max_per_window: RULES.max_per_window,
    cooldown_min: RULES.cooldown_min,
  };
}

// ── Live pass ──────────────────────────────────────────────────────────────
// Decides at the last few closed M5 bars (a slow or jittered cycle must not skip
// the bar it was meant to read) and logs only what the rules actually fire.
export async function livePass(base44: any, opts: { write: boolean }) {
  const now = Date.now();

  // The ledger read comes first. Outside the session windows, with nothing being
  // followed, there is nothing this pass could decide or record — so the candle
  // read is skipped entirely rather than repeated every five minutes all night.
  const priorRes = await base44.asServiceRole.entities.PaperPullback.filter(
    { strategy_key: STRATEGY_KEY },
    { sort: "-candle_time", limit: 200 },
  );
  const rows: any[] = priorRes?.items ?? [];
  const lastBarClose = Math.floor(now / BAR_MS) * BAR_MS;
  const nearWindow = [0, 1, 2].some((k) => windowOf(lastBarClose - k * BAR_MS) != null);
  if (!nearWindow && !rows.some((r) => r.status === "active")) {
    return {
      ok: true,
      mode: opts.write ? "run" : "dry_run",
      written: false,
      skipped: "Outside the London and New York windows, and no paper signal is open",
      spread: null,
      created: [],
      followed: [],
      ledger: summarise(rows),
    };
  }

  const { m5, m15 } = await readFrames(base44);
  if (!m5.length || !m15.length) {
    return { ok: false, reason: "No stored gold candles to read" };
  }

  const prepared = prepare(m5, m15);
  const lastClosed = lastClosedIndex(m5, now);
  const spread = await spreadState(base44, now);

  const priors: PriorSignal[] = rows.map((r) => ({
    direction: r.direction,
    opened_ms: Number(r.candle_time) + BAR_MS,
    window_key: r.window_key,
    status: r.status,
  }));
  const keys = new Set<string>(rows.map((r) => r.key));

  const created: any[] = [];
  const freshKeys = new Set<string>();
  const verdicts: any[] = [];

  // The newest three closed bars, oldest first, so the spam gate sees this
  // pass's own earlier signals the way the live cycle would have.
  const from = Math.max(0, lastClosed - 2);
  for (let i = from; i <= lastClosed; i += 1) {
    const bar = m5[i];
    if (!bar) continue;
    const closeMs = bar.t + BAR_MS;
    const verdict = evaluateAt(prepared, i);
    if (!verdict.ok) {
      verdicts.push({ bar: iso(bar.t), at_entry: false, reason: verdict.reason });
      continue;
    }
    const setup = verdict.setup as Setup;

    if (spread.blocked) {
      verdicts.push({ bar: iso(bar.t), at_entry: true, blocked: true, reason: `Spread ${spread.spread} is wider than the ${spread.limit} limit` });
      continue;
    }
    const key = `${SYMBOL}:${STRATEGY_KEY}:${bar.t}`;
    if (keys.has(key)) {
      verdicts.push({ bar: iso(bar.t), at_entry: true, blocked: true, reason: "Already logged at this bar" });
      continue;
    }
    const blocked = gate(priors, setup, closeMs);
    if (blocked) {
      verdicts.push({ bar: iso(bar.t), at_entry: true, blocked: true, reason: blocked });
      continue;
    }

    const record = {
      key,
      strategy_key: STRATEGY_KEY,
      strategy: STRATEGY_NAME,
      symbol: SYMBOL,
      direction: setup.direction,
      candle_time: bar.t,
      entry_price: setup.entry_price,
      stop_price: setup.stop_price,
      target_price: setup.target_price,
      risk_distance: setup.risk_distance,
      rr: setup.rr,
      stop_source: setup.stop_source,
      swing_extreme: setup.swing_extreme,
      atr_m5: setup.atr_m5,
      zone_kind: setup.zone_kind,
      zone_level: setup.zone_level,
      zone_low: setup.zone_low,
      zone_high: setup.zone_high,
      m15_sma50: setup.m15_sma50,
      m15_bias: setup.m15_bias,
      session_key: setup.session_key,
      session_label: setup.session_label,
      window_key: setup.window_key,
      spread_used: spread.spread,
      spread_limit: spread.limit,
      status: "active" as const,
      opened_at: iso(closeMs),
      last_seen: iso(now),
    };

    if (opts.write) {
      const saved = await base44.asServiceRole.entities.PaperPullback.create(record);
      rows.push(saved);
    }
    keys.add(key);
    freshKeys.add(key);
    priors.push({ direction: setup.direction, opened_ms: closeMs, window_key: setup.window_key, status: "active" });
    created.push({
      key,
      direction: setup.direction,
      bar: iso(bar.t),
      entry: setup.entry_price,
      stop: setup.stop_price,
      target: setup.target_price,
      rr: setup.rr,
      window: setup.session_label,
      zone: setup.zone_kind,
    });
    verdicts.push({ bar: iso(bar.t), at_entry: true, blocked: false, reason: "Caught at entry" });
  }

  // Follow every open paper signal to its target, its stop or the 90-minute
  // time stop. Existing rows only — nothing else is ever touched.
  const followed: any[] = [];
  const open = rows.filter((r) => r.status === "active" && keys.has(r.key) && !freshKeys.has(r.key));
  for (const row of open) {
    const out = follow(
      Number(row.entry_price),
      Number(row.stop_price),
      Number(row.target_price),
      row.direction,
      Number(row.candle_time),
      m5,
      now,
    );
    const changed =
      out.status !== row.status ||
      Number(row.bars_held) !== out.bars ||
      Number(row.r_multiple) !== out.r;
    if (opts.write && changed) {
      await base44.asServiceRole.entities.PaperPullback.update(row.id, {
        status: out.status,
        exit_price: out.exit_price,
        r_multiple: out.r,
        best_r: out.best_r,
        worst_r: out.worst_r,
        bars_held: out.bars,
        outcome: out.note,
        closed_at: out.closed_ms ? iso(out.closed_ms) : null,
        last_seen: iso(now),
      });
      Object.assign(row, { status: out.status, r_multiple: out.r, bars_held: out.bars });
    }
    followed.push({ key: row.key, status: out.status, r: out.r, note: out.note });
  }

  return {
    ok: true,
    mode: opts.write ? "run" : "dry_run",
    written: opts.write,
    strategy: STRATEGY_NAME,
    strategy_key: STRATEGY_KEY,
    bar: lastClosed >= 0 ? iso(m5[lastClosed].t) : null,
    spread,
    rules: rulesUsed(),
    verdicts,
    created,
    followed,
    ledger: summarise(rows),
  };
}

// ── Replay pass ────────────────────────────────────────────────────────────
// The same rules over the stored history, read-only: no create, no update, no
// delete. Returns what the strategy would have caught and how it would have
// finished.
export async function replayPass(base44: any, days: number) {
  const { m5, m15 } = await readFrames(base44);
  if (!m5.length || !m15.length) {
    return { ok: false, reason: "No stored gold candles to read" };
  }
  const prepared = prepare(m5, m15);
  const end = m5[m5.length - 1].t + BAR_MS;
  const cutoff = end - days * 86400000;

  const priors: (PriorSignal & { closed_ms: number | null })[] = [];
  const setups: any[] = [];
  const skipped: Record<string, number> = {};

  for (let i = 0; i < m5.length; i += 1) {
    const closeMs = m5[i].t + BAR_MS;
    if (closeMs < cutoff || closeMs > end) continue;
    const verdict = evaluateAt(prepared, i);
    if (!verdict.ok) {
      skipped[verdict.reason] = (skipped[verdict.reason] || 0) + 1;
      continue;
    }
    const setup = verdict.setup as Setup;
    // Gate on the priors as they stood at this bar.
    const snap: PriorSignal[] = priors.map((p) => ({
      direction: p.direction,
      opened_ms: p.opened_ms,
      window_key: p.window_key,
      status: p.closed_ms != null && p.closed_ms <= closeMs ? p.status : "active",
    }));
    const blocked = gate(snap, setup, closeMs);
    if (blocked) {
      skipped[blocked] = (skipped[blocked] || 0) + 1;
      continue;
    }
    const out = follow(
      setup.entry_price,
      setup.stop_price,
      setup.target_price,
      setup.direction,
      setup.candle_time,
      m5,
      end,
    );
    setups.push({
      bar: iso(m5[i].t),
      direction: setup.direction,
      entry: setup.entry_price,
      stop: setup.stop_price,
      target: setup.target_price,
      rr: setup.rr,
      zone: setup.zone_kind,
      window: setup.session_label,
      status: out.status,
      exit: out.exit_price,
      r: out.r,
      bars: out.bars,
      note: out.note,
    });
    priors.push({
      direction: setup.direction,
      opened_ms: closeMs,
      window_key: setup.window_key,
      status: out.status,
      closed_ms: out.closed_ms,
    });
  }

  return {
    ok: true,
    mode: "replay",
    written: false,
    days,
    from: iso(cutoff),
    to: iso(end),
    rules: rulesUsed(),
    skipped,
    setups,
    // The tally reads r_multiple on real rows; a replay row carries its result
    // as r, so it is mapped before the same summary runs.
    result: summarise(setups.map((s) => ({ ...s, r_multiple: s.r }))),
  };
}