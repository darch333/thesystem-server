import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { SYMBOLS, SCANNER_TIMEFRAMES } from "../../shared/scanner/config.ts";
import { boardHealth } from "../../shared/market/feed.ts";
import { loadSetups } from "../../shared/scanner/playbook.ts";

// Data health.
//
// What the Data Health page reads: which source served each series, whether it
// failed over, when it last updated, how many bars it holds, how many gaps it
// carries and whether it is stale enough that the scanner is blocking on it.

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const body = await req.json().catch(() => ({}));

    const symbols: string[] = Array.isArray(body?.symbols) && body.symbols.length ? body.symbols : SYMBOLS;
    const timeframes: string[] = Array.isArray(body?.timeframes) && body.timeframes.length
      ? body.timeframes
      : SCANNER_TIMEFRAMES;

    // This is the call the interface makes first, so it is also where the
    // playbook is created if it has never been initialised. Reading it is a
    // no-op once the three starter setups exist.
    const setups = await loadSetups(base44);

    const series = await boardHealth(base44, symbols, timeframes);

    return Response.json({
      series,
      // The board itself, so the interface never keeps its own copy of the list.
      symbols,
      timeframes,
      setups: setups.map((s) => ({ setup_key: s.setup_key, name: s.name, mode: s.mode, enabled: s.enabled })),
      blocked: series.filter((s) => s.stale).map((s) => `${s.symbol} ${s.timeframe}`),
      failing: series.filter((s) => s.failover_from).map((s) => `${s.symbol} ${s.timeframe}`),
      sources: [...new Set(series.map((s) => s.source).filter(Boolean))],
    });
  } catch (error: any) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}