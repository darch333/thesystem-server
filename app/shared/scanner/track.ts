// Forward tracking.
//
// Every signal the scanner fires is stored and followed to its outcome. The
// record is durable: a trade's terms are frozen when it is caught, the live
// price and the excursion are refreshed on every pass, and it is closed the
// moment price settles it or the window runs out.
//
// It also protects the operator. If a setup's expectancy over its last thirty
// settled signals on an instrument is negative, the setup is disabled for that
// instrument and the operator is told.

import type { Candle } from "../market/types.ts";
import type { SignalCandidate } from "./scan.ts";
import { performanceStats } from "./stats.ts";
import { loadSetups } from "./playbook.ts";

// A signal that has not resolved after this many entry bars is expired. On the
// 15-minute entry timeframe that is twenty-four hours.
export const EXPIRY_BARS = 96;
const PROTECTION_WINDOW = 30;
const READ_LIMIT = 400;

const round = (n: any, dp = 2) => (Number.isFinite(Number(n)) ? Number(Number(n).toFixed(dp)) : null);

const rAt = (price: number, entry: number, risk: number, long: boolean) =>
  Number.isFinite(price) && Number.isFinite(entry) && risk ? (long ? price - entry : entry - price) / risk : null;

export interface TrackArgs {
  firedBySymbol: Record<string, SignalCandidate[]>;
  framesBySymbol: Record<string, Record<string, Candle[]>>;
  now: number;
}

export interface TrackResult {
  opened: number;
  settled: number;
  expired: number;
  tracked: number;
  protection: { setup: string; symbol: string; expectancy: number; note: string }[];
}

// A signal row as stored — the frozen terms plus the live mark.
function rowFrom(candidate: SignalCandidate, now: number) {
  return {
    signal_key: candidate.signal_key,
    symbol: candidate.symbol,
    name: candidate.name,
    setup_key: candidate.setup_key,
    setup_name: candidate.setup_name,
    mode: candidate.mode,
    direction: candidate.direction,
    digits: candidate.digits,
    entry_price: candidate.entry_price,
    invalidation: candidate.invalidation,
    targets: candidate.targets,
    target_price: candidate.target_price,
    rr: candidate.rr,
    risk_distance: candidate.risk_distance,
    atr: candidate.atr,
    score: candidate.score,
    score_parts: candidate.score_parts,
    reasons: candidate.reasons,
    trigger_note: candidate.trigger_note,
    session: candidate.session,
    volatility: candidate.volatility,
    trend_bias: candidate.trend_bias,
    trend_filter: candidate.trend_filter,
    context: candidate.context,
    current_price: candidate.entry_price,
    r_multiple: 0,
    best_r: 0,
    worst_r: 0,
    bars_held: 0,
    status: "active",
    outcome: "Open — waiting on the market",
    opened_at: new Date(now).toISOString(),
    last_seen: new Date(now).toISOString(),
  };
}

export async function trackSignals(base44: any, args: TrackArgs): Promise<TrackResult> {
  const { firedBySymbol, framesBySymbol, now } = args;

  const openRes = await base44.asServiceRole.entities.TradeSignal.filter(
    { status: "active" },
    { limit: READ_LIMIT, sort: "-opened_at" },
  );
  const open: any[] = openRes?.items || [];
  const openKeys = new Set(open.map((r: any) => r.signal_key));

  // ── 1. Open a row for every signal fired this pass that is not already stored.
  const fresh: any[] = [];
  Object.values(firedBySymbol).forEach((list) => {
    list.forEach((c) => {
      if (openKeys.has(c.signal_key)) return;
      fresh.push(rowFrom(c, now));
    });
  });
  if (fresh.length) await base44.asServiceRole.entities.TradeSignal.bulkCreate(fresh);

  // ── 2. Follow every open row through the bars printed since it was caught.
  const updates: any[] = [];
  let settled = 0;
  let expired = 0;

  open.forEach((r) => {
    const candles = framesBySymbol[r.symbol]?.M15 || [];
    if (!candles.length) return;

    const since = r.opened_at ? Date.parse(r.opened_at) : 0;
    const bars = candles.filter((c: Candle) => c.t > since);
    const long = r.direction === "buy";
    const entry = Number(r.entry_price);
    const stop = Number(r.invalidation);
    const target = Number(r.target_price);
    const risk = Number(r.risk_distance) || Math.abs(entry - stop);

    let best = Number(r.best_r) || 0;
    let worst = Number(r.worst_r) || 0;
    let result: { status: string; price: number; r: number; outcome: string } | null = null;

    for (const c of bars) {
      const favourable = rAt(long ? c.h : c.l, entry, risk, long);
      const adverse = rAt(long ? c.l : c.h, entry, risk, long);
      if (favourable != null) best = Math.max(best, favourable);
      if (adverse != null) worst = Math.min(worst, adverse);

      const stopHit = Number.isFinite(stop) && (long ? c.l <= stop : c.h >= stop);
      const targetHit = Number.isFinite(target) && (long ? c.h >= target : c.l <= target);
      // A bar that took both is read as the stop: the record never flatters itself.
      if (stopHit) {
        result = { status: "lost", price: stop, r: -1, outcome: `Stopped out at ${stop}` };
        break;
      }
      if (targetHit) {
        result = { status: "won", price: target, r: rAt(target, entry, risk, long) ?? 0, outcome: `Reached the target at ${target}` };
        break;
      }
    }

    const last = bars.length ? Number(bars[bars.length - 1].c) : entry;
    const mark = rAt(last, entry, risk, long);
    const patch: any = {
      id: r.id,
      current_price: last,
      best_r: round(best),
      worst_r: round(worst),
      bars_held: bars.length,
      r_multiple: result ? round(result.r) : round(mark),
      last_seen: new Date(now).toISOString(),
    };

    if (result) {
      settled += 1;
      patch.status = result.status;
      patch.exit_price = result.price;
      patch.closed_at = new Date(now).toISOString();
      patch.outcome = result.outcome;
    } else if (bars.length >= EXPIRY_BARS) {
      expired += 1;
      patch.status = "expired";
      patch.exit_price = last;
      patch.closed_at = new Date(now).toISOString();
      patch.outcome = `Expired after ${EXPIRY_BARS} bars at ${round(mark)}R`;
    } else {
      patch.status = "active";
      patch.outcome = mark == null ? "Open — waiting on the market" : `Open — ${round(mark)}R`;
    }

    updates.push(patch);
  });

  if (updates.length) await base44.asServiceRole.entities.TradeSignal.bulkUpdate(updates);

  // ── 3. Auto-protection. A setup that keeps losing on one instrument is
  // switched off for that instrument, and the operator is told why.
  const protection: TrackResult["protection"] = [];
  const settledRes = await base44.asServiceRole.entities.TradeSignal.filter(
    { status: { $in: ["won", "lost", "expired"] } },
    { limit: READ_LIMIT, sort: "-closed_at" },
  );
  const settledRows: any[] = settledRes?.items || [];

  const setups = await loadSetups(base44);
  const bySetupSymbol = new Map<string, any[]>();
  settledRows.forEach((r) => {
    const key = `${r.setup_key}|${r.symbol}`;
    if (!bySetupSymbol.has(key)) bySetupSymbol.set(key, []);
    bySetupSymbol.get(key)!.push(r);
  });

  const updatesToSetups: any[] = [];
  for (const [key, rows] of bySetupSymbol.entries()) {
    const [setupKey, symbol] = key.split("|");
    const setup = setups.find((s) => s.setup_key === setupKey);
    if (!setup) continue;
    if ((setup.disabled_symbols || []).includes(symbol)) continue;

    const recent = rows.slice(0, PROTECTION_WINDOW);
    if (recent.length < PROTECTION_WINDOW) continue;

    const stats = performanceStats(recent);
    if (stats.expectancy == null || stats.expectancy >= 0) continue;

    const note = `${setup.name} was disabled on ${symbol} automatically: negative expectancy of ${stats.expectancy}R over its last ${recent.length} settled signals.`;
    protection.push({ setup: setup.name, symbol, expectancy: stats.expectancy, note });

    updatesToSetups.push({
      id: (await findSetupId(base44, setupKey)),
      disabled_symbols: [...(setup.disabled_symbols || []), symbol],
      protection_note: note,
    });
  }

  const valid = updatesToSetups.filter((u) => u.id);
  if (valid.length) {
    await base44.asServiceRole.entities.Setup.bulkUpdate(valid);
    await notifyOperator(base44, protection);
  }

  return { opened: fresh.length, settled, expired, tracked: updates.length, protection };
}

async function findSetupId(base44: any, setupKey: string): Promise<string | null> {
  const res = await base44.asServiceRole.entities.Setup.filter({ setup_key: setupKey }, { limit: 1 });
  return res?.items?.[0]?.id || null;
}

// The operator is told in plain language, by email, once per auto-disable. A
// failed notification never stops the scan.
async function notifyOperator(base44: any, protection: TrackResult["protection"]): Promise<void> {
  if (!protection.length) return;
  try {
    // User entity: only the plain list form is available — fetch and filter here.
    const users = await base44.asServiceRole.entities.User.list();
    const all = Array.isArray(users) ? users : users?.items || [];
    const admins = all.filter((u: any) => u.role === "admin" && u.email);
    if (!admins.length) return;
    const body = [
      "The System's auto-protection has switched a setup off for one instrument.",
      "",
      ...protection.map((p) => `· ${p.note}`),
      "",
      "The setup keeps its history. It can be re-enabled from the Playbook page.",
    ].join("\n");
    for (const admin of admins) {
      await base44.asServiceRole.integrations.Core.SendEmail({
        to: admin.email,
        subject: "The System: a setup was disabled automatically",
        body,
      });
    }
  } catch {
    // Notification is best-effort; the protection itself is already stored.
  }
}