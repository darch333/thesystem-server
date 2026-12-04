import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { resolveFxSession } from '../../shared/fxrelayer/memberSession.ts';
import { num, ticketOf, samePrice } from '../../shared/fxrelayer/positions.ts';
import { FX_BASE, fxGet } from '../../shared/fxrelayer/urls.ts';
import { recordSpeed } from '../../shared/trades/speed.ts';

// Moves a broker-side stop-loss to a position's entry price (breakeven) through
// FXRelayer, then reads the position back until the broker actually holds the
// new stop — so the confirmation is the broker's own state, never a visual
// change in the app.
//
// The position can be named by its broker ticket (open positions list) or
// matched by symbol + direction (+ entry tolerance, + volume) for flows that
// never saw the ticket.

export default async function(req) {
  try {
    const startedAt = Date.now();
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

    const auth = { 'Authorization': `Bearer ${apiKey}`, 'Accept': 'application/json' };
    const load = async () => {
      const res = await fxGet(`/sessions/${encodeURIComponent(sessionId)}/positions`, {
        headers: auth,
        signal: AbortSignal.timeout(20000)
      });
      return (await res.json().catch(() => null))?.data?.positions ?? null;
    };

    const positions = await load();
    if (!Array.isArray(positions)) {
      return Response.json({ error: 'FXRelayer returned no positions list' }, { status: 502 });
    }

    const hasTicket = body?.ticket != null && String(body.ticket).length > 0;
    let target = null;
    if (hasTicket) {
      target = positions.find((p) => String(ticketOf(p)) === String(body.ticket)) || null;
      if (!target) {
        return Response.json({ error: 'That position is not open on the broker' }, { status: 404 });
      }
    } else {
      // Without a ticket the stop move is named by instrument + direction:
      // exactly one matching position is modified — several matches change
      // nothing and hand the ticket list back so the member chooses.
      const direction = String(body?.direction || '').toLowerCase();
      if (!body?.symbol || (direction !== 'buy' && direction !== 'sell')) {
        return Response.json({ error: 'ticket, or symbol + direction (buy|sell), is required' }, { status: 400 });
      }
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
            confirmed: false,
            multiple: true,
            matches: list.map(ticketOf).filter((t) => t != null),
            error: `More than one ${String(body.symbol).toUpperCase()} ${direction} position is open — nothing was changed. Choose which ticket to lock.`
          }
        );
      }
      target = list[0];
    }

    const ticket = ticketOf(target);
    const entry = num(target.open_price ?? target.price_open);
    if (entry == null) {
      return Response.json({ error: 'The broker did not report an entry price for this position' }, { status: 502 });
    }

    const currentSl = num(target.sl);
    if (samePrice(currentSl, entry)) {
      return Response.json({ confirmed: true, already_at_entry: true, ticket, entry_price: entry, broker_sl: currentSl });
    }

    const intentId = crypto.randomUUID();
    const res = await fetch(`${FX_BASE}/sessions/${encodeURIComponent(sessionId)}/positions/${encodeURIComponent(String(ticket))}`, {
      method: 'PATCH',
      headers: { ...auth, 'Content-Type': 'application/json', 'Idempotency-Key': intentId },
      body: JSON.stringify({ sl: entry, intent_id: intentId }),
      signal: AbortSignal.timeout(30000)
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const me = await base44.auth.me().catch(() => null);
      await recordSpeed(base44.asServiceRole, {
        kind: 'breakeven',
        result: 'refused',
        latency_ms: Date.now() - startedAt,
        instrument: String(target?.symbol || body?.symbol || ''),
        member: me,
        intent_id: intentId,
        ticket,
        detail: data?.error?.message || `Broker refused the stop move (${res.status})`
      });
      return Response.json(
        { error: data?.error?.message || `FXRelayer rejected the stop modification (${res.status})`, intent_id: intentId },
        { status: 502 }
      );
    }

    // Broker-side confirmation: read the position back until its stop equals entry.
    let brokerSl = null;
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 700));
      const after = await load().catch(() => null);
      const again = Array.isArray(after)
        ? after.find((p) => String(ticketOf(p)) === String(ticket))
        : null;
      const sl = again ? num(again.sl) : null;
      if (sl != null) brokerSl = sl;
      if (samePrice(brokerSl, entry)) break;
    }

    const lockedIn = samePrice(brokerSl, entry);
    const me = await base44.auth.me().catch(() => null);
    await recordSpeed(base44.asServiceRole, {
      kind: 'breakeven',
      result: lockedIn ? 'filled' : 'failed',
      latency_ms: Date.now() - startedAt,
      instrument: String(target?.symbol || body?.symbol || ''),
      member: me,
      intent_id: intentId,
      ticket,
      detail: lockedIn ? null : 'The broker did not confirm the stop at entry'
    });

    return Response.json({
      confirmed: lockedIn,
      ticket,
      entry_price: entry,
      broker_sl: brokerSl,
      error: samePrice(brokerSl, entry) ? null : 'The broker did not confirm the stop at entry yet'
    });
  } catch (error) {
    return Response.json({ error: 'Stop modification failed' }, { status: 500 });
  }
}