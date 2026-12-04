import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { pollLiveFeed, purgeClosedHistory } from "../../shared/fxrelayer/liveFeed.ts";

// The live feed the scanner board and the charts read.
//
// Every call resolves the broker's live quotes through the central poller,
// folds them into the stored candle series — the stored FXRelayer history up
// to the last closed bar, FXRelayer's live quotes from there on — and returns
// the freshest quotes plus the newest bars of every series requested. The
// scheduled poll calls this with no symbols, so every instrument keeps
// building bars even when nobody is online — every run budgeted inside the gateway window, closed slots never holding a tick-built bar.

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    // Housekeeping: drops invented bars from the stored history once, on
    // request. Admin only — a member's read must never rewrite the store.
    if (body?.purge_closed === true) {
      if (user.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });
      const report = await purgeClosedHistory(base44, body?.symbols);
      return Response.json({ ok: true, purged: report });
    }
    const result = await pollLiveFeed(base44, {
      symbols: Array.isArray(body?.symbols) && body.symbols.length ? body.symbols : undefined,
      timeframes: body?.timeframes || undefined,
      includeHistory: body?.include_history === true,
      persist: body?.persist !== false,
      limit: Number.isFinite(Number(body?.limit)) && Number(body?.limit) > 0 ? Number(body.limit) : undefined,
    });
    return Response.json(result);
  } catch (error: any) {
    // A failed poll must never take the keepalive step down with it: the
    // schedule runs this function and then sessionKeepalive — returning 200
    // with the error recorded keeps the workflow on its feet and the keepalive
    // step always reached.
    return Response.json({ ok: false, error: String(error?.message || error).slice(0, 300) });
  }
}