import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { loadUniverse, resolveSymbol } from "../../shared/fxrelayer/universe.ts";
import { symbolConfig } from "../../shared/scanner/config.ts";
import { DEFAULT_SYMBOLS } from "../../shared/market/symbols.ts";
import { CONTEXT_SYMBOLS } from "../../shared/market/context.ts";
import { loadInstrumentFramesStored } from "../../shared/market/readSeries.ts";
import { analyseInstrument } from "../../shared/analysis/analyse.ts";
import { measureCorrelation } from "../../shared/analysis/correlation.ts";
import { readContext, contextFactorsFor, dailyBias } from "../../shared/analysis/context.ts";
import type { ContextRead } from "../../shared/analysis/context.ts";
import { trackScannerSignals } from "../../shared/tracking/ledger.ts";
import { nextCoverageBatch } from "../../shared/scanner/coverage.ts";
import type { Candle } from "../../shared/market/types.ts";

// The analysis pass.
//
// Reads the stored candles, runs the whole engine over each instrument, and
// writes the result where the scanner can read it: the instrument's current
// state, the setups it is tracking through their lifecycle, and the events that
// just happened.
//
// It reads the market through the provider abstraction, so pointing the system
// at StarTrader later changes nothing in here.

const TIMEFRAMES = ["D1", "H4", "H1", "M15", "M5"];
// Context is read on the daily series, with the hourly one for timing.
const CONTEXT_TIMEFRAMES = ["D1", "H1"];

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const body = await req.json().catch(() => ({}));

    const user = await base44.auth.me().catch(() => null);
    if (user && user.role !== 'admin') {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    const universe = await loadUniverse(base44);
    const provider = { id: "fxrelayer", label: "FXRelayer · StarTrader MT5" };
    // The coverage list comes from the offered set (the availability verdicts)
    // plus the desk's core board, rotated a batch at a time — never a fixed
    // three-name list, and never the whole list in one run.
    const coverage = await nextCoverageBatch(base44, Number(body?.batch) || undefined);
    const symbols: string[] = Array.isArray(body?.symbols) && body.symbols.length ? body.symbols : coverage.symbols;
    const now = Date.now();

    // Read the whole board first: the cross-market layer measures its
    // relationships against every instrument's history, so nothing can be
    // analysed until the data is in hand.
    const framesBySymbol: Record<string, any[]> = {};
    for (const symbol of symbols) {
      framesBySymbol[symbol] = await loadInstrumentFramesStored(base44, symbol, TIMEFRAMES);
    }

    // The context series. Read for the environment only — they are never scanned
    // for setups and never produce a BUY or SELL of their own.
    const contextFrames: Record<string, any[]> = {};
    for (const cs of CONTEXT_SYMBOLS) {
      contextFrames[cs] = await loadInstrumentFramesStored(base44, cs, CONTEXT_TIMEFRAMES);
    }

    const dailyBySymbol: Record<string, Candle[]> = {};
    symbols.forEach((s) => {
      const f = (framesBySymbol[s] || []).find((x: any) => x.tf === "D1");
      if (f) dailyBySymbol[s] = f.candles;
    });

    // Relationships are measured from the stored history, never assumed. Each
    // context instrument is compared against every instrument with enough
    // overlapping daily bars for the number to mean something.
    const contextReads: ContextRead[] = CONTEXT_SYMBOLS.map((cs) => {
      const frames = contextFrames[cs] || [];
      const daily = frames.find((f: any) => f.tf === "D1")?.candles || [];
      if (!daily.length) return null;
      const correlations = Object.keys(dailyBySymbol)
        .map((s) => measureCorrelation(s, daily, dailyBySymbol[s]))
        .filter((c) => c.value != null)
        .sort((a, b) => b.strength - a.strength);
      return readContext({
        symbol: cs,
        frames,
        providerId: provider.id,
        providerLabel: provider.label,
        providerSymbol: resolveSymbol(universe, cs)?.broker || null,
        delayed: false,
        now,
        correlations,
      });
    }).filter((r): r is ContextRead => r != null);

    const states: any[] = [];
    const skipped: string[] = [];

    for (const symbol of symbols) {
      const frames = framesBySymbol[symbol] || [];
      if (!frames.length) {
        skipped.push(symbol);
        continue;
      }
      // Context is read against the instrument's own lean, not in place of it.
      const bias = dailyBySymbol[symbol] ? dailyBias(dailyBySymbol[symbol]) : "range";
      const ctx = contextFactorsFor(symbol, bias, contextReads);
      const state = analyseInstrument({
        symbol,
        frames,
        providerId: provider.id,
        providerLabel: provider.label,
        providerSymbol: resolveSymbol(universe, symbol)?.broker || null,
        assetType: symbolConfig(symbol)?.assetType || null,
        delayed: false,
        now,
        context: ctx,
      });
      if (!state) {
        skipped.push(symbol);
        continue;
      }
      states.push(state);
    }

    // ── Cooldown. The same idea may not republish inside the hour on the same
    // instrument and direction — unless the last one already reached its target
    // or was stopped, in which case the idea is finished, not repeating. A call
    // inside its cooldown is stood down to WATCH with the reason stated, so
    // nothing is drawn, published or counted as a new signal.
    if (states.length) {
      const COOLDOWN_MS = 60 * 60 * 1000;
      const since = new Date(now - COOLDOWN_MS).toISOString();
      const recentRes = await base44.asServiceRole.entities.ScannerSignal.filter(
        { opened_at: { $gte: since } },
        { limit: 200, sort: '-opened_at', fields: ['symbol', 'direction', 'status', 'opened_at'] },
      ).catch(() => null);
      const recent: any[] = recentRes?.items || [];
      states.forEach((s: any) => {
        if (s.state !== 'BUY SETUP' && s.state !== 'SELL SETUP') return;
        const prior = recent.find((r) => r.symbol === s.symbol && r.direction === s.direction);
        if (!prior) return;
        if (prior.status === 'won' || prior.status === 'lost') return;
        const mins = Math.max(0, Math.round((now - Date.parse(prior.opened_at)) / 60000));
        s.state = 'WATCH';
        s.grade = 'NO TRADE';
        s.direction = 'neutral';
        s.no_trade_reasons = [
          ...(s.no_trade_reasons || []),
          `Cooldown — the same ${s.symbol} ${prior.direction} idea was caught ${mins} minute${mins === 1 ? '' : 's'} ago and has not reached its target or its stop`,
        ];
      });
    }

    // Persist the cross-market read. Stored as context, never as a setup.
    if (contextReads.length) {
      await base44.asServiceRole.entities.MarketContext.upsert(
        contextReads.map((r) => {
          const rec: any = { ...r, analysed_at: new Date(now).toISOString() };
          ["momentum", "rsi", "change_pct", "last_time"].forEach((k) => {
            if (rec[k] == null) delete rec[k];
          });
          return rec;
        }),
        { key: "symbol" },
      );
    }

    if (!states.length) {
      return Response.json({
        analysed: 0,
        skipped,
        context_series: contextReads.length,
        note: 'No stored candles yet — run the bars backfill first.',
      });
    }

    if (body?.dryRun) {
      return Response.json({
        dry_run: true,
        skipped,
        read: states.map((s) => ({
          symbol: s.symbol,
          state: s.state,
          grade: s.grade,
          score: s.score,
          direction: s.direction,
          regime: s.regime,
          quality: s.data_quality,
          bars: s.bars_analysed,
          no_trade: s.no_trade_reasons,
        })),
      });
    }

    // One live read per instrument.
    await base44.asServiceRole.entities.InstrumentState.upsert(states, { key: 'symbol' });

    // ── Setup lifecycle. A setup that is still being called stays one record
    // with its original first_seen; one that is no longer being called is
    // closed as invalidated rather than silently disappearing.
    const existingRes = await base44.asServiceRole.entities.SetupRecord.filter({ status: 'active' }, { limit: 300 });
    const existing: any[] = existingRes?.items || [];
    const existingByKey = new Map(existing.map((r: any) => [r.setup_key, r]));

    const live = states.filter((s) => s.state === 'BUY SETUP' || s.state === 'SELL SETUP');
    const records = live.map((s) => {
      const setupKey = `${s.symbol}:${s.timeframe}:${s.direction}`;
      const previous: any = existingByKey.get(setupKey);
      return {
        setup_key: setupKey,
        symbol: s.symbol,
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
        entry_price: s.price,
        invalidation: s.invalidation,
        targets: s.targets,
        rr: s.rr,
        data_quality: s.data_quality,
        status: 'active',
        first_seen: previous?.first_seen || new Date(now).toISOString(),
        last_seen: new Date(now).toISOString(),
      };
    });

    if (records.length) {
      await base44.asServiceRole.entities.SetupRecord.upsert(records, { key: 'setup_key' });
    }

    // ── Clearing finished setups. A setup lives only while it is still live:
    // the moment price takes its stop, prints its final target, or the engine
    // stops calling it, it is cleared. The board only ever carries trades that
    // are still in play, so nothing finished is left marked on the chart.
    const liveKeys = new Set(records.map((r) => r.setup_key));
    const finished: string[] = [];
    existing.forEach((r: any) => {
      if (!symbols.includes(r.symbol)) return;
      // The engine is no longer calling it — the setup has gone.
      if (!liveKeys.has(r.setup_key)) {
        finished.push(r.id);
        return;
      }
      const entryCandles = (framesBySymbol[r.symbol] || []).find((f: any) => f.tf === r.timeframe)?.candles || [];
      const since = r.first_seen ? Date.parse(r.first_seen) : 0;
      const bars = entryCandles.filter((c: Candle) => c.t >= since);
      const buy = r.direction === 'buy';
      const stopHit =
        Number.isFinite(r.invalidation) && bars.some((c: Candle) => (buy ? c.l <= r.invalidation : c.h >= r.invalidation));
      const finalTarget = Array.isArray(r.targets) && r.targets.length ? Number(r.targets[r.targets.length - 1].price) : null;
      const targetHit =
        Number.isFinite(finalTarget) && bars.some((c: Candle) => (buy ? c.h >= finalTarget : c.l <= finalTarget));
      if (stopHit || targetHit) finished.push(r.id);
    });

    if (finished.length) {
      await base44.asServiceRole.entities.SetupRecord.deleteMany({ id: { $in: finished } });
    }

    // ── The scanner's own ledger. The setup records above are a snapshot of
    // what is being called right now; this keeps a durable row per caught
    // setup, followed to its result and kept for a day.
    const ledger = await trackScannerSignals(base44, { states, framesBySymbol, now });

    // ── Events. Keyed by instrument, timeframe, type and time, so the same
    // event is stored once however often the engine re-runs.
    const events: any[] = [];
    states.forEach((s) => {
      (s.events || []).forEach((e: any) => {
        if (!e.time) return;
        events.push({
          event_key: `${s.symbol}:${s.timeframe}:${e.type}:${e.time}`,
          symbol: s.symbol,
          timeframe: s.timeframe,
          event_type: e.type,
          direction: e.direction,
          price: e.price,
          strength: e.strength,
          evidence: e.evidence,
          occurred_at: new Date(e.time).toISOString(),
        });
      });
    });

    if (events.length) {
      await base44.asServiceRole.entities.MarketEvent.upsert(events, { key: 'event_key' });
    }

    return Response.json({
      analysed: states.length,
      skipped,
      setups_active: records.length,
      setups_cleared: finished.length,
      scanner_signals: ledger,
      events: events.length,
      context_series: contextReads.length,
      context: contextReads.map((r) => ({
        symbol: r.symbol,
        name: r.name,
        klass: r.klass,
        asset_type: r.asset_type,
        price: r.price,
        direction: r.direction,
        regime: r.regime,
        quality: r.quality_status,
        relationships: r.correlations.length,
        strongest: r.correlations.slice(0, 3).map((c: any) => `${c.partner} r=${c.value} (${c.regime})`),
      })),
      read: states.map((s) => ({
        symbol: s.symbol,
        state: s.state,
        grade: s.grade,
        score: s.score,
        regime: s.regime,
        quality: s.data_quality,
        context_factors: (s.context_factors || []).length,
      })),
    });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}