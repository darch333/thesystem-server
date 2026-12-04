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
      payload = await fxSessionFetch(sessionId, 'orders', { retries: 1 });
    } catch (error: any) {
      return Response.json({ error: error?.message || `FXRelayer orders request failed (${error?.status ?? 502})` }, { status: error?.status === 404 ? 404 : 502 });
    }
    // FXRelayer wraps the result: { ok: true, data: { orders: [...] } }
    const orders = payload?.data?.orders;
    if (!Array.isArray(orders)) {
      return Response.json({ error: 'FXRelayer returned no orders list' }, { status: 502 });
    }

    // Keep nulls as null — an unknown value is never turned into zero.
    const pick = (v) => (v === null || v === undefined) ? null : v;

    return Response.json({
      session_id: sessionId,
      count: orders.length,
      orders: orders.map((o) => ({
        symbol: pick(o.symbol),
        volume: pick(o.volume),
        order_kind: pick(o.order_kind ?? o.type),
        price: pick(o.price),
        sl: pick(o.sl),
        tp: pick(o.tp)
      }))
    });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}