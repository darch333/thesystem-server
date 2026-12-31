import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { resolveFxSession } from '../../shared/fxrelayer/memberSession.ts';
import { ensureFxSession } from '../../shared/fxrelayer/ensureSession.ts';
import { fxSessionFetch } from '../../shared/fxrelayer/fxFetch.ts';
import { num, ticketOf, samePrice } from '../../shared/fxrelayer/positions.ts';
import { FX_BASE } from '../../shared/fxrelayer/urls.ts';
import { actionFault } from '../../shared/fxrelayer/fault.ts';

// Moves a live position's stop-loss to a given price through FXRelayer — the
// chart's stop line dragged and confirmed by the member. The position is named
// by its broker ticket; confirmation is the broker's own state, read back until
// the position actually holds the new stop.

export default async function (req) {
  try {
    const body = await req.json().catch(() => ({}));
    const base44 = createClientFromRequest(req);
    const resolved = await resolveFxSession(base44, body);
    if (resolved.error) {
      return Response.json({ error: resolved.error }, { status: resolved.status });
    }

    const newSl = num(body?.sl);
    if (newSl == null || newSl <= 0) {
      return Response.json({ error: 'A valid stop-loss price is required' }, { status: 400 });
    }
    const hasTicket = body?.ticket != null && String(body.ticket).length > 0;
    if (!hasTicket) {
      return Response.json({ error: 'ticket is required' }, { status: 400 });
    }

    let sessionId = resolved.sessionId;
    const loadPositions = async (sid) => {
      try {
        const payload = await fxSessionFetch(sid, 'positions', { retries: 1 });
        return { list: payload?.data?.positions ?? null, dead: false };
      } catch (error) {
        return { list: null, dead: error?.status === 404 };
      }
    };

    // Fast path: the ticket names the position, so the change goes straight to
    // the broker with no list read first (that read alone could take seconds).
    // Only a rejected or dead session falls back to the slower, safer route.
    const ticket = String(body.ticket);
    const sendPatch = async (sid) => {
      const id = crypto.randomUUID();
      const r = await fetch(`${FX_BASE}/sessions/${encodeURIComponent(sid)}/positions/${encodeURIComponent(ticket)}`, {
        method: 'PATCH',
        headers: {
          'Authorization': `Bearer ${process.env.FXRELAYER_API_KEY}`,
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'Idempotency-Key': id
        },
        body: JSON.stringify({ sl: newSl, intent_id: id }),
        signal: AbortSignal.timeout(15000)
      });
      return { res: r, data: await r.json().catch(() => null), intentId: id };
    };
    let sent = await sendPatch(sessionId);
    if ((sent.res.status === 404 || sent.res.status === 401) && resolved.request) {
      const reEnsured = await ensureFxSession(base44, resolved.request, resolved.entity, { forceProbe: true });
      if (reEnsured.ok) {
        sessionId = reEnsured.sessionId;
        sent = await sendPatch(sessionId);
      }
    }
    const res = sent.res;
    const data = sent.data;
    const intentId = sent.intentId;
    if (!res.ok) {
      return Response.json(
        { error: data?.error?.message || `FXRelayer rejected the stop change (${res.status})`, intent_id: intentId },
        { status: 502 }
      );
    }
    // The broker's own answer often already carries the new level.
    const echoed = num(data?.data?.sl ?? data?.sl ?? data?.position?.sl ?? data?.data?.position?.sl);
    if (samePrice(echoed, newSl)) {
      return Response.json({ confirmed: true, ticket, stop_price: newSl, broker_sl: echoed, error: null });
    }

    // Broker-side confirmation: read the position back until it holds the new stop.
    // The broker normally holds the level on its first or second answer, so the
    // read-back starts almost immediately and gives up after two seconds — the
    // short wait is what makes a chart tick feel instant.
    let brokerSl = null;
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, i === 0 ? 100 : 250));
      const after = await loadPositions(sessionId).catch(() => ({ list: null }));
      const again = Array.isArray(after.list)
        ? after.list.find((p) => String(ticketOf(p)) === String(ticket))
        : null;
      const sl = again ? num(again.sl) : null;
      if (sl != null) brokerSl = sl;
      if (samePrice(brokerSl, newSl)) break;
    }

    return Response.json({
      confirmed: samePrice(brokerSl, newSl),
      ticket,
      stop_price: newSl,
      broker_sl: brokerSl,
      error: samePrice(brokerSl, newSl) ? null : 'The broker did not confirm the new stop yet'
    });
  } catch (error) {
    // Nothing reaches the member as an HTTP code or a platform message: the
    // real cause is logged and the answer is a plain sentence.
    const fault = actionFault(error, 'stop change');
    console.log(`[setPositionStop] ${new Date().toISOString()} failed: ${fault.detail}`);
    return Response.json({ error: fault.error }, { status: fault.status });
  }
}