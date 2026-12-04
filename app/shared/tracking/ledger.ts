// The scanner's own trade ledger.
//
// The engine's setup records are a snapshot of what is being called right now.
// This is the durable record beside it: one row per setup the scanner caught,
// followed from the moment it was called until the market settles it.
//
// A trade's terms — the candle it was caught on, its entry, stop and every
// target — are frozen when it is caught and never move.
//
// ── How a result is decided (result rule v2) ──
//
// A signal is followed until ONE of three things happens, and only one of them
// is ever recorded:
//
//   1. it reaches its first target — a WIN, permanently. Reaching TP1 makes it a
//      win even if price later runs to the stop; the highest target it reached is
//      kept with it;
//   2. it hits its stop before it ever reached a target — a LOSS;
//   3. it is still open after 12 hours — a time stop.
//
// A bar that touches the stop and a target both is read as the stop. The engine
// going quiet no longer closes anything: a setup the scanner stopped calling is
// followed to its own result, not marked abandoned. Rows recorded under the old
// rule keep their old status and are never recounted.

import { notifyScannerSignals } from "../push/events.ts";

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
// The longest a signal is held open. Past this it is closed at the market.
export const TIME_STOP_HOURS = 12;
const TIME_STOP_MS = TIME_STOP_HOURS * 60 * 60 * 1000;
const READ_LIMIT = 800;

const round = (n: any) => (Number.isFinite(Number(n)) ? Number(Number(n).toFixed(2)) : null);

// The R a price represents, measured from the trade's entry, in its direction.
const rAt = (price: number, entry: number, risk: number, buy: boolean) =>
  Number.isFinite(price) && Number.isFinite(entry) && risk ? (buy ? price - entry : entry - price) / risk : null;

const keyOf = (r: any) => `${r.symbol}:${r.timeframe}:${r.direction}`;

export async function trackScannerSignals(
  base44: any,
  args: { states: any[]; framesBySymbol: Record<string, any[]>; now: number },
) {
  const { states, framesBySymbol, now } = args;
  const live = states.filter((s) => s.state === "BUY SETUP" || s.state === "SELL SETUP");
  const liveKeys = new Set(live.map(keyOf));

  const cutoff = new Date(now - RETENTION_MS).toISOString();
  const res = await base44.asServiceRole.entities.ScannerSignal.filter(
    { opened_at: { $gte: cutoff } },
    { limit: READ_LIMIT, sort: "-opened_at" },
  );
  const items: any[] = res?.items || [];

  const activeByKey = new Map<string, any>();
  const latestByKey = new Map<string, any>();
  items.forEach((r) => {
    const k = keyOf(r);
    if (!latestByKey.has(k)) latestByKey.set(k, r);
    if (r.status === "active" && !activeByKey.has(k)) activeByKey.set(k, r);
  });

  // ── 1. Open a row for every setup being called that is not already tracked.
  const fresh = live
    .filter((s) => {
      const k = keyOf(s);
      if (activeByKey.has(k)) return false;
      // The last row for this setup was settled while the engine was still
      // calling it — the same trade, already counted.
      const prev = latestByKey.get(k);
      return !(prev && prev.closed_while_called);
    })
    .map((s) => ({
      signal_key: `${keyOf(s)}:${now}`,
      symbol: s.symbol,
      name: s.name,
      timeframe: s.timeframe,
      direction: s.direction,
      state: s.state,
      grade: s.grade,
      score: s.score,
      confidence: s.confidence,
      regime: s.regime,
      session: s.session,
      volatility: s.volatility,
      confluences: s.reasons,
      conflicts: s.conflicts,
      mtf: s.mtf || [],
      move: s.move || null,
      digits: s.digits,
      // The candle it was caught on, and the terms it was caught with: stored
      // once, here, and never recalculated from a later read.
      candle_time: Number(s.candle_ms) || null,
      entry_price: s.price,
      invalidation: s.invalidation,
      targets: s.targets,
      rr: s.rr,
      risk_distance: s.risk_distance,
      current_price: s.price,
      r_multiple: 0,
      best_r: 0,
      worst_r: 0,
      hit_targets: [],
      result_rule: "v2",
      time_stop_hours: TIME_STOP_HOURS,
      closed_while_called: false,
      status: "active",
      outcome: "Open — waiting on the market",
      opened_at: new Date(now).toISOString(),
      last_seen: new Date(now).toISOString(),
      data_quality: s.data_quality,
      provider_label: s.provider_label,
    }));

  if (fresh.length) await base44.asServiceRole.entities.ScannerSignal.bulkCreate(fresh);

  // A push per setup the scanner has just caught, to every member with that
  // switch on. Best effort, and after the rows are stored: the ledger is
  // never held up by a phone.
  if (fresh.length) await notifyScannerSignals(base44.asServiceRole, fresh).catch(() => null);

  // ── 2. Follow every open row, and every row that already won (a win keeps
  // collecting the further targets it reaches), through the bars printed since.
  const updates: any[] = [];

  items
    .filter((r) => r.status === "active" || r.status === "won")
    .forEach((r) => {
      const candles = (framesBySymbol[r.symbol] || []).find((f: any) => f.tf === r.timeframe)?.candles || [];
      const openedMs = Number(r.candle_time) || (r.opened_at ? Date.parse(r.opened_at) : 0);
      // Only bars that opened after the signal's own candle — the bar it was
      // caught on is where the entry came from and must not settle the trade.
      const bars = candles.filter((c: any) => c.t > openedMs);

      const buy = r.direction === "buy";
      const entry = Number(r.entry_price);
      const stop = Number(r.invalidation);
      const risk = Number(r.risk_distance) || Math.abs(entry - stop);
      const targets = Array.isArray(r.targets) ? r.targets : [];

      let best = Number(r.best_r) || 0;
      let worst = Number(r.worst_r) || 0;
      const hit = new Set<string>(r.hit_targets || []);
      let result: "won" | "lost" | null = r.status === "won" ? "won" : null;
      let exitPrice: number | null = null;
      let exitLabel: string | null = null;

      for (const c of bars) {
        const favourable = rAt(buy ? c.h : c.l, entry, risk, buy);
        const adverse = rAt(buy ? c.l : c.h, entry, risk, buy);
        if (favourable != null) best = Math.max(best, favourable);
        if (adverse != null) worst = Math.min(worst, adverse);

        const touched = targets.filter(
          (t: any) => Number.isFinite(Number(t.price)) && (buy ? c.h >= Number(t.price) : c.l <= Number(t.price)),
        );

        const stopHit = Number.isFinite(stop) && (buy ? c.l <= stop : c.h >= stop);

        if (result === "won") {
          // Already a win: reaching a further target raises the high-water mark,
          // and nothing that happens afterwards can take the win away.
          touched.forEach((x: any) => hit.add(x.label));
          continue;
        }
        if (stopHit) {
          // A bar that took the stop and a target both is read as the stop.
          result = "lost";
          exitPrice = stop;
          break;
        }
        if (touched.length) {
          const furthest = touched[touched.length - 1];
          touched.forEach((x: any) => hit.add(x.label));
          result = "won";
          exitPrice = Number(furthest.price);
          exitLabel = furthest.label;
          break;
        }
      }

      const last = bars.length ? Number(bars[bars.length - 1].c) : entry;
      const mark = rAt(last, entry, risk, buy);
      const stillCalled = liveKeys.has(keyOf(r));

      const highest = [...hit].sort((a, b) => Number(String(b).replace(/\D/g, "")) - Number(String(a).replace(/\D/g, "")))[0] || null;

      const patch: any = {
        id: r.id,
        current_price: last,
        best_r: round(best),
        worst_r: round(worst),
        hit_targets: [...hit],
        highest_target: highest,
        last_seen: new Date(now).toISOString(),
      };

      if (result === "won") {
        patch.status = "won";
        patch.r_multiple = round(r.status === "won" ? Number(r.r_multiple) || best : (exitPrice != null ? rAt(exitPrice, entry, risk, buy) : best));
        patch.exit_price = r.status === "won" ? r.exit_price ?? last : exitPrice;
        patch.closed_at = r.closed_at || new Date(now).toISOString();
        patch.closed_while_called = stillCalled;
        patch.outcome = `Won — reached ${highest || exitLabel || "its first target"}${hit.size > 1 ? ` (${hit.size} targets)` : ""}`;
      } else if (result === "lost") {
        patch.status = "lost";
        patch.r_multiple = -1;
        patch.exit_price = exitPrice ?? stop;
        patch.closed_at = new Date(now).toISOString();
        patch.closed_while_called = stillCalled;
        patch.outcome = `Stopped out at ${round(exitPrice ?? stop)}`;
      } else if (now - openedMs >= TIME_STOP_MS) {
        // Neither level in the time allowed: closed at the market, one result.
        patch.status = "expired";
        patch.r_multiple = round(mark);
        patch.exit_price = last;
        patch.closed_at = new Date(now).toISOString();
        patch.closed_while_called = false;
        patch.outcome = `Time stop — ${TIME_STOP_HOURS} hours, closed at ${round(last)} (${round(mark)}R)`;
      } else {
        // Still open. The engine going quiet changes nothing: the trade runs
        // until its own target, its own stop, or the time stop.
        patch.status = "active";
        patch.outcome = mark == null ? "Open — waiting on the market" : `Open — ${round(mark)}R`;
      }

      updates.push(patch);
    });

  if (updates.length) await base44.asServiceRole.entities.ScannerSignal.bulkUpdate(updates);

  return { opened: fresh.length, tracked: updates.length, time_stop_hours: TIME_STOP_HOURS, result_rule: "v2" };
}