import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import {
  SYMBOLS,
  SCANNER_TIMEFRAMES,
  DEFAULT_SCORE_THRESHOLD,
  STALE_PERIODS,
  NEWS_WINDOW_MIN,
  ENTRY_TF,
} from "../../shared/scanner/config.ts";
import { loadBoard, syncBoard } from "../../shared/market/feed.ts";
import { prepareContext } from "../../shared/context/engine.ts";
import { scanAt } from "../../shared/scanner/scan.ts";
import { loadSetups } from "../../shared/scanner/playbook.ts";
import { trackSignals } from "../../shared/scanner/track.ts";
import { nextCoverageBatch } from "../../shared/scanner/coverage.ts";
import { newsRisk } from "../../shared/market/calendar.ts";
import type { CalendarEvent } from "../../shared/market/calendar.ts";
import { staleAfter } from "../../shared/market/quality.ts";
import { tfMs } from "../../shared/market/timeframes.ts";
import type { Candle } from "../../shared/market/types.ts";

// The scan cycle.
//
// Runs on candle close and never on a tick: the context is read at the last
// *completed* bar of the entry timeframe, so a still-forming candle can never
// fire a signal. Every enabled setup is evaluated against that context, every
// filter is applied, and what survives is scored and stored.

// The last bar of the entry series that has finished forming.
function lastClosedIndex(candles: Candle[], timeframe: string, now: number): number {
  let i = candles.length - 1;
  const ms = tfMs(timeframe);
  while (i > 0 && candles[i].t + ms > now) i -= 1;
  return i;
}

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const body = await req.json().catch(() => ({}));

    const user = await base44.auth.me().catch(() => null);
    if (user && user.role !== 'admin') {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    const now = Date.now();
    // The same rotated coverage the analysis pass uses: the offered set plus the
    // core board, a batch a run, so the scan never scales with the whole list.
    const coverage = await nextCoverageBatch(base44, Number(body?.batch) || undefined);
    const symbols: string[] = Array.isArray(body?.symbols) && body.symbols.length ? body.symbols : coverage.symbols;
    const threshold = Number.isFinite(Number(body?.threshold)) ? Number(body.threshold) : DEFAULT_SCORE_THRESHOLD;

    // A dry run decides exactly as a live pass does and writes nothing: no
    // signal, no tracker row, no seeded setup, no change to any existing record.
    const dryRun = Boolean(body?.dryRun);

    // A manual run can refresh the data first; the scheduled cycle calls the
    // data function on its own and leaves this off.
    let sync: any = null;
    if (body?.sync) {
      const result = await syncBoard(base44, symbols, SCANNER_TIMEFRAMES, { backfill: Boolean(body?.backfill) });
      sync = { stored: result.stored, failed: result.failed, sources: result.sources };
    }

    // ── The playbook, as it currently stands. A dry run reads the defaults
    // when the playbook is empty instead of creating them.
    const setups = await loadSetups(base44, { seed: !dryRun });
    const active = setups.filter((s) => s.enabled);
    if (!active.length) {
      return Response.json({ scanned: 0, note: 'No setup is enabled, so nothing was scanned.' });
    }

    // ── The calendar, read from what the data cycle stored.
    const evRes = await base44.asServiceRole.entities.EconomicEvent.list({ limit: 400 });
    const events: CalendarEvent[] = (evRes?.items || []).map((e: any) => ({
      event_key: e.event_key,
      title: e.title,
      country: e.country,
      currency: e.currency,
      impact: e.impact,
      at: Date.parse(e.at),
      forecast: e.forecast ?? null,
      previous: e.previous ?? null,
    }));

    // ── One open signal per instrument at a time.
    const openRes = await base44.asServiceRole.entities.TradeSignal.filter({ status: 'active' }, { limit: 200 });
    const openSymbols = new Set<string>((openRes?.items || []).map((r: any) => r.symbol));

    // The board read is per instrument AND timeframe now, and it reports what
    // each series actually returned so a dry run can show the coverage.
    const seriesReads: any[] = [];
    const board = await loadBoard(base44, symbols, SCANNER_TIMEFRAMES, {
      onSeries: (s) =>
        seriesReads.push({
          series: `${s.symbol}:${s.timeframe}`,
          bars: s.bars,
          wanted: s.wanted,
          pages: s.pages,
          newest: s.newest ? new Date(s.newest).toISOString() : null,
          daily_grid: s.daily_grid,
          daily_dropped: s.daily_dropped,
        }),
    });

    const firedBySymbol: Record<string, any[]> = {};
    const framesBySymbol: Record<string, Record<string, Candle[]>> = {};
    const skipped: { symbol: string; reason: string }[] = [];
    const read: any[] = [];

    for (const symbol of symbols) {
      const frames: Record<string, Candle[]> = {};
      SCANNER_TIMEFRAMES.forEach((tf) => {
        frames[tf] = board[`${symbol}:${tf}`] || [];
      });
      framesBySymbol[symbol] = frames;

      const entry = frames[ENTRY_TF] || [];
      if (!entry.length) {
        skipped.push({ symbol, reason: 'No candles stored yet' });
        continue;
      }

      // Stale data blocks every signal on the instrument.
      const lastBar = entry[entry.length - 1].t;
      if (staleAfter(lastBar, ENTRY_TF, now, STALE_PERIODS)) {
        skipped.push({ symbol, reason: 'Data is stale — the last candle is older than two periods' });
        continue;
      }

      const prepared = prepareContext(frames);
      if (!prepared) {
        skipped.push({ symbol, reason: 'Not enough stored history on every timeframe' });
        continue;
      }

      const index = lastClosedIndex(entry, ENTRY_TF, now);
      const news = newsRisk(events, symbol, now, NEWS_WINDOW_MIN);
      const evaluation = scanAt(prepared, symbol, active, news, index, { threshold, openSymbols });

      firedBySymbol[symbol] = evaluation.fired;
      read.push({
        symbol,
        frames: Object.fromEntries(SCANNER_TIMEFRAMES.map((tf) => [tf, (frames[tf] || []).length])),
        bar: new Date(entry[index].t).toISOString(),
        session: evaluation.context?.session.name ?? null,
        volatility: evaluation.context?.volatility.regime ?? null,
        bias: evaluation.context?.bias.state ?? null,
        trend: evaluation.context?.trend.state ?? null,
        news_risk: news.risk,
        news_available: news.available,
        fired: evaluation.fired.length,
        verdicts: evaluation.verdicts.map((v) => ({
          setup: v.name,
          passed: v.passed,
          reason: v.passed ? v.reasons[0] || '' : v.reject,
        })),
      });
    }

    const tracked = dryRun
      ? { dry_run: true, note: 'Nothing was written. This is what the pass would have decided.' }
      : await trackSignals(base44, { firedBySymbol, framesBySymbol, now });

    const published = Object.values(firedBySymbol).flat().filter((c: any) => c.mode === 'live');

    return Response.json({
      dry_run: dryRun,
      scanned: read.length,
      skipped,
      sync,
      threshold,
      series: seriesReads,
      fired: Object.values(firedBySymbol).flat().length,
      published: published.length,
      tracked,
      read,
      signals: Object.values(firedBySymbol)
        .flat()
        .map((c: any) => ({
          signal: `${c.symbol} ${c.direction.toUpperCase()} · ${c.setup_name} · score ${c.score} · ${c.rr}R · ${c.mode.toUpperCase()}`,
          bar: c.fired_at,
        })),
    });
  } catch (error: any) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}