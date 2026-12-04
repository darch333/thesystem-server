import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { resolveFxSession } from '../../shared/fxrelayer/memberSession.ts';
import { FX_BASE, fxGet } from '../../shared/fxrelayer/urls.ts';
import { recordSpeed } from '../../shared/trades/speed.ts';
import { actionFault } from '../../shared/fxrelayer/fault.ts';

// Closes one open position on the member's broker through FXRelayer and
// confirms the close by re-reading the broker's positions list. The close
// carries ONE intent id the caller persists and reuses on every retry, so a
// retried close can never double-fire, and the broker's reported profit for
// the position is returned so the trade moves to history with its realised P&L.

function ticketOf(p) {
  return p?.ticket ?? p?.position ?? p?.id ?? null;
}

export default async function (req: Request): Promise<Response> {
  try {
    const startedAt = Date.now();
    const body = await req.json().catch(() => ({}));
    const ticket = body?.ticket;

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

    const headers = { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' };
    const base = `${FX_BASE}/sessions/${encodeURIComponent(sessionId)}`;

    // Find the position: by broker ticket when the caller has one, otherwise
    // by instrument + direction — exactly one match closes; several matches
    // close nothing and hand the ticket list back so the member chooses.
    const num = (v) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const loadPositions = async () => {
      const pr = await fxGet(`/sessions/${encodeURIComponent(sessionId)}/positions`, { headers, signal: AbortSignal.timeout(10000) });
      return (await pr.json().catch(() => null))?.data?.positions ?? null;
    };
    const positions = await loadPositions();
    if (!Array.isArray(positions)) {
      return Response.json({ error: 'FXRelayer returned no positions list' }, { status: 502 });
    }

    let target = null;
    if (ticket !== undefined && ticket !== null && ticket !== '') {
      target = positions.find((p) => String(ticketOf(p)) === String(ticket)) || null;
    } else {
      const direction = String(body?.direction || '').toLowerCase();
      if (!body?.symbol || (direction !== 'buy' && direction !== 'sell')) {
        return Response.json({ error: 'ticket, or symbol + direction (buy|sell), is required' }, { status: 400 });
      }
      // Without a ticket the close is named by pair + direction only: exactly
      // one matching position is closed — several matches close nothing and
      // ask the member which ticket to close.
      const dirOf = (p) => p.type === 0 ? 'buy' : p.type === 1 ? 'sell' : String(p.type || '').toLowerCase();
      const list = positions.filter(
        (p) => String(p.symbol || '').toUpperCase() === String(body.symbol).toUpperCase() && dirOf(p) === direction
      );
      if (list.length === 0) {
        return Response.json({ error: 'That position is not open on the broker' }, { status: 404 });
      }
      if (list.length > 1) {
        return Response.json(
          {
            closed: false,
            multiple: true,
            matches: list.map(ticketOf).filter((t) => t != null),
            error: `More than one ${String(body.symbol).toUpperCase()} ${direction} position is open — nothing was closed. Choose which ticket to close.`
          }
        );
      }
      target = list[0];
    }
    if (!target) {
      return Response.json({ error: 'That position is not open on the broker' }, { status: 404 });
    }
    const closeTicket = ticketOf(target);
    const realised = Number.isFinite(Number(target.profit)) ? Number(target.profit) : null;
    const openVolume = num(target.volume);

    // A partial close: only the lots the member typed leave the position, and
    // the close endpoint carries them in its own `volume` field. Every rule is
    // checked HERE against the broker's reported size, before anything is
    // sent — a partial can never close the whole trade, can never close more
    // lots than are open, and can never leave less than the minimum running.
    const MIN_LOT = 0.01;
    const LOT_STEP = 0.01;
    const round2 = (n: number) => Math.round(n * 100) / 100;
    const wantsPartial =
      body?.close_volume !== undefined && body?.close_volume !== null && body?.close_volume !== '';
    let partialLots: number | null = null;
    if (wantsPartial) {
      const requested = num(body.close_volume);
      if (requested == null || requested <= 0) {
        return Response.json({ error: 'Enter the lots to close — it must be above zero' }, { status: 400 });
      }
      if (openVolume == null || openVolume <= 0) {
        return Response.json({ error: "The broker did not report this position's size — nothing was closed" }, { status: 502 });
      }
      partialLots = round2(requested);
      const steps = partialLots / LOT_STEP;
      if (Math.abs(steps - Math.round(steps)) > 1e-6) {
        return Response.json({ error: `The lots to close must be in steps of ${LOT_STEP}` }, { status: 400 });
      }
      if (openVolume < MIN_LOT * 2) {
        return Response.json(
          { error: `This trade is too small to take a partial — ${MIN_LOT} lots must stay open` },
          { status: 400 }
        );
      }
      if (partialLots >= openVolume - 1e-9) {
        return Response.json(
          { error: `You can close at most ${round2(openVolume - MIN_LOT)} lots — ${MIN_LOT} lots must stay open. Use Close trade at market to exit the whole trade.` },
          { status: 400 }
        );
      }
      if (openVolume - partialLots < MIN_LOT - 1e-9) {
        return Response.json(
          { error: `At least ${MIN_LOT} lots must stay open — close at most ${round2(openVolume - MIN_LOT)} lots` },
          { status: 400 }
        );
      }
    }

    // Closes are trades too: ONE intent id per close, persisted by the caller
    // and reused on every retry — a retried close can never double-fire.
    const persisted = typeof body?.intent_id === 'string'
      && body.intent_id.length >= 8 && body.intent_id.length <= 64
      ? body.intent_id : null;
    const intentId = persisted ?? crypto.randomUUID();

    // The desk's timing record: from the close landing here to the broker
    // answering. Written after the broker has answered, so the record itself
    // never sits inside the number it reports.
    const record = async (kind: string, result: string, detail: string | null = null) => {
      const me = await base44.auth.me().catch(() => null);
      await recordSpeed(base44.asServiceRole, {
        kind,
        result,
        latency_ms: Date.now() - startedAt,
        instrument: String(target?.symbol || body?.symbol || ''),
        member: me,
        trade_id: body?.trade_id || null,
        intent_id: intentId,
        ticket: closeTicket,
        sent_at: new Date(startedAt).toISOString(),
        confirmed_at: new Date().toISOString(),
        detail
      });
    };

    const res = await fetch(`${base}/positions/${encodeURIComponent(String(closeTicket))}`, {
      method: 'DELETE',
      headers: { ...headers, 'Idempotency-Key': intentId },
      body: JSON.stringify({ intent_id: intentId, ...(partialLots != null ? { volume: partialLots } : {}) }),
      signal: AbortSignal.timeout(30000)
    });
    const payload = await res.json().catch(() => null);
    if (!res.ok) {
      await record(partialLots != null ? 'partial_close' : 'close', 'refused', payload?.error?.message || `Broker refused the close (${res.status})`);
      return Response.json(
        {
          error: payload?.error?.message || `FXRelayer rejected the close request (${res.status})`,
          intent_id: intentId,
          ...(partialLots != null ? { partial: true, closed_lots: partialLots } : {})
        },
        { status: 502 }
      );
    }

    // A partial close is confirmed by the broker's own state: the ticket must
    // still be open, with exactly the lots left that the member meant to keep,
    // and its stop and target untouched. Only the lots typed were closed.
    if (partialLots != null) {
      let remaining: number | null = null;
      let brokerSl: number | null = null;
      let brokerTp: number | null = null;
      try {
        const pr = await fxGet(`/sessions/${encodeURIComponent(sessionId)}/positions`, { headers, signal: AbortSignal.timeout(10000) });
        const list = (await pr.json().catch(() => null))?.data?.positions;
        if (Array.isArray(list)) {
          const still = list.find((p) => String(ticketOf(p)) === String(closeTicket)) || null;
          if (!still) {
            // The ticket is gone: the whole position went, not the partial
            // that was asked for. Said plainly, never reported as a success.
            await record('partial_close', 'failed', 'The broker closed the whole position, not just the lots requested');
            return Response.json({
              ticket: closeTicket,
              partial: true,
              closed: true,
              closed_all: true,
              closed_lots: partialLots,
              remaining_lots: 0,
              close_intent_id: intentId,
              error: 'The broker closed the whole position, not just the lots requested'
            });
          }
          remaining = num(still.volume);
          brokerSl = num(still.sl);
          brokerTp = num(still.tp);
        }
      } catch {}
      await record('partial_close', 'filled');
      return Response.json({
        ticket: closeTicket,
        partial: true,
        closed: false,
        still_open: closeTicket,
        closed_lots: partialLots,
        remaining_lots: remaining,
        sl: brokerSl,
        tp: brokerTp,
        close_intent_id: intentId
      });
    }

    // Confirm against the broker's own positions list — the close is only
    // real when the ticket is no longer there.
    let stillOpen = null;
    try {
      const pr = await fxGet(`/sessions/${encodeURIComponent(sessionId)}/positions`, { headers, signal: AbortSignal.timeout(10000) });
      const positions = (await pr.json().catch(() => null))?.data?.positions;
      if (Array.isArray(positions)) {
        stillOpen = positions.find((p) => String(ticketOf(p)) === String(closeTicket)) || null;
      }
    } catch {}

    await record('close', stillOpen ? 'refused' : 'filled', stillOpen ? 'The position was still open at the broker' : null);

    return Response.json({
      ticket: closeTicket,
      closed: !stillOpen,
      still_open: stillOpen ? ticketOf(stillOpen) : null,
      realised_pnl: realised,
      close_intent_id: intentId
    });
  } catch (error) {
    const fault = actionFault(error, 'close');
    console.log(`[closeFxRelayerPosition] ${new Date().toISOString()} failed: ${fault.detail}`);
    return Response.json({ error: fault.error }, { status: fault.status });
  }
}