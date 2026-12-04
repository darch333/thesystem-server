import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { resolveFxSession } from '../../shared/fxrelayer/memberSession.ts';
import { fxSessionFetch } from '../../shared/fxrelayer/fxFetch.ts';

export default async function(req: Request): Promise<Response> {
  try {
    const body = await req.json().catch(() => ({}));
    const base44 = createClientFromRequest(req);
    const resolved = await resolveFxSession(base44, body);
    if (resolved.error) {
      return Response.json({ error: resolved.error }, { status: resolved.status });
    }
    const sessionId = resolved.sessionId;

    const apiKey = process.env.FXRELAYER_API_KEY;
    if (!apiKey) {
      return Response.json({ error: 'FXRELAYER_API_KEY is not configured' }, { status: 500 });
    }

    let payload = null;
    try {
      payload = await fxSessionFetch(sessionId, 'positions', { retries: 1 });
    } catch (error: any) {
      return Response.json({ error: error?.message || `FXRelayer positions request failed (${error?.status ?? 502})` }, { status: error?.status === 404 ? 404 : 502 });
    }
    // FXRelayer wraps the result: { ok: true, data: { positions: [...] } }
    const positions = payload?.data?.positions;
    if (!Array.isArray(positions)) {
      return Response.json({ error: 'FXRelayer returned no positions list' }, { status: 502 });
    }

    // Keep nulls as null — an unknown value is never turned into zero.
    const pick = (v) => (v === null || v === undefined) ? null : v;

    return Response.json({
      session_id: sessionId,
      count: positions.length,
      positions: positions.map((p) => ({
        ticket: pick(p.ticket),
        symbol: pick(p.symbol),
        volume: pick(p.volume),
        type: pick(p.type),
        open_price: pick(p.open_price ?? p.price_open),
        profit: pick(p.profit),
        current_price: pick(p.current_price ?? p.price_current),
        sl: pick(p.sl),
        tp: pick(p.tp)
      }))
    });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}