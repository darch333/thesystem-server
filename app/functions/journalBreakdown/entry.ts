import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { normaliseSymbol, retroSupported, buildTradeBreakdown } from "../../shared/analysis/retro.ts";

// The retrospective trade breakdown endpoint.
//
// Given a closed journal trade, it replays the live engine over real
// historical candles around the entry and exit and stores the readout on the
// trade. Three ways to call it:
//   { trade_id }            — one journal trade, breakdown stored on it
//   { all }                 — every closed XAUUSD/BTCUSD trade lacking one
//   { trade: {...} }        — an inline closed trade, breakdown returned only
//
// NAS100 is refused until its historical data source is upgraded.

const MAX_TRADES_PER_RUN = 4;

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    const body = await req.json().catch(() => ({}));

    // ── Inline trade: analyse it, return the breakdown, store nothing. ──
    if (body?.trade && typeof body.trade === 'object') {
      const t = body.trade;
      const symbol = normaliseSymbol(t.symbol);
      if (!symbol || !retroSupported(symbol)) {
        return Response.json({ error: `${t.symbol || 'That symbol'} is not wired for retrospective breakdowns yet` }, { status: 400 });
      }
      if (t.entry_price == null || t.exit_price == null) {
        return Response.json({ error: 'Both an entry and an exit price are needed' }, { status: 400 });
      }
      const built = await buildTradeBreakdown(base44, symbol, {
        entry_price: Number(t.entry_price),
        exit_price: Number(t.exit_price),
        trade_date: t.trade_date,
        direction: t.direction || null,
        entry_ts: Number(t.entry_ts) > 0 ? Number(t.entry_ts) : null,
        exit_ts: Number(t.exit_ts) > 0 ? Number(t.exit_ts) : null,
      });
      return Response.json({ generated: [{ symbol, breakdown: built.breakdown }] });
    }

    const force = Boolean(body?.force);

    // ── One trade by id ──
    if (body?.trade_id) {
      let trade: any = null;
      try {
        trade = await base44.entities.TradeJournal.get(body.trade_id);
      } catch {
        trade = null;
      }
      if (!trade) return Response.json({ error: 'Trade not found' }, { status: 404 });
      const owns = trade.created_by_id === user.id || trade.owner_user_id === user.id || user.role === 'admin';
      if (!owns) return Response.json({ error: 'Forbidden' }, { status: 403 });

      const result = await analyseOne(base44, trade, force);
      if (!result.ok) return Response.json({ error: result.reason }, { status: 400 });
      return Response.json({ generated: [{ id: trade.id, symbol: result.symbol, breakdown: result.breakdown }] });
    }

    // ── Every closed trade the member has that lacks a breakdown ──
    const candidates: any[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 3; page += 1) {
      const res = await base44.entities.TradeJournal.filter({}, { sort: '-trade_date', limit: 200, cursor });
      const items = res?.items || [];
      candidates.push(...items);
      if (!res?.has_more || !res?.next_cursor) break;
      cursor = res.next_cursor;
    }

    const generated: any[] = [];
    const skipped: { symbol: any; reason: string }[] = [];
    let remaining = 0;

    for (const trade of candidates) {
      const symbol = normaliseSymbol(trade.symbol);
      if (trade.breakdown && !force) continue;
      if (!trade.entry_price || !trade.exit_price) {
        skipped.push({ symbol: trade.symbol, reason: 'No entry and exit prices on this record' });
        continue;
      }
      if (!symbol || !retroSupported(symbol)) {
        skipped.push({ symbol: trade.symbol, reason: 'Historical data source not wired for this instrument yet' });
        continue;
      }
      if (generated.length >= MAX_TRADES_PER_RUN) {
        remaining += 1;
        continue;
      }
      const result = await analyseOne(base44, trade, force);
      if (result.ok) {
        generated.push({ id: trade.id, symbol: result.symbol, verdict: result.breakdown.verdict });
      } else {
        skipped.push({ symbol: trade.symbol, reason: result.reason });
      }
    }

    return Response.json({ generated: generated.length, skipped, remaining });
  } catch (error: any) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}

// Analyse one stored trade and persist the breakdown on it.
async function analyseOne(base44: any, trade: any, force: boolean): Promise<any> {
  const symbol = normaliseSymbol(trade.symbol);
  if (!symbol || !retroSupported(trade.symbol)) {
    return { ok: false, reason: 'Historical data source not wired for this instrument yet' };
  }
  try {
    const built = await buildTradeBreakdown(base44, symbol, {
      entry_price: Number(trade.entry_price),
      exit_price: Number(trade.exit_price),
      trade_date: trade.trade_date,
      direction: trade.direction || null,
    });
    if (!force && trade.breakdown_at && new Date(trade.breakdown_at) >= new Date(built.entry_at || 0)) {
      // Already has a breakdown that was generated after this analysis ran — skip quietly.
    }
    await base44.entities.TradeJournal.update(trade.id, {
      breakdown: built.breakdown,
      breakdown_at: new Date().toISOString(),
    });
    return { ok: true, symbol, breakdown: built.breakdown };
  } catch (error: any) {
    return { ok: false, reason: String(error?.message || error).slice(0, 200) };
  }
}