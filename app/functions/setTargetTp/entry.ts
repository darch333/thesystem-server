import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { resolveFxSession } from '../../shared/fxrelayer/memberSession.ts';
import { ensureFxSession } from '../../shared/fxrelayer/ensureSession.ts';
import { fxSessionFetch } from '../../shared/fxrelayer/fxFetch.ts';
import { num, ticketOf, matches, samePrice } from '../../shared/fxrelayer/positions.ts';
import { FX_BASE } from '../../shared/fxrelayer/urls.ts';
import { actionFault } from '../../shared/fxrelayer/fault.ts';

// Changes a live position's take profit through FXRelayer — a member moving
// their target from, say, TP1 to TP2 after the trade is already open. The
// broker's position is named by its ticket when the caller knows it, and
// otherwise matched on the broker's own positions list by symbol, direction,
// entry price and lot size. Confirmation is the broker's own state: the
// position is read back until it actually holds the new target.

export default async function (req) {
  try {
    const body = await req.json().catch(() => ({}));
    const base44 = createClientFromRequest(req);
    const resolved = await resolveFxSession(base44, body);
    if (resolved.error) {
      return Response.json({ error: resolved.error }, { status: resolved.status });
    }

    const newTp = num(body?.tp);
    if (newTp == null || newTp <= 0) {
      return Response.json({ error: 'A valid take-profit price is required' }, { status: 400 });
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

    // Fast path when the ticket is known: straight to the broker, no list read
    // first. A rejected or dead session falls back to the slower route below.
    const knownTicket = body?.ticket != null && String(body.ticket).length > 0 ? String(body.ticket) : null;
    const patchTp = async (sid, tk) => {
      const id = crypto.randomUUID();
      const r = await fetch(`${FX_BASE}/sessions/${encodeURIComponent(sid)}/positions/${encodeURIComponent(String(tk))}`, {
        method: 'PATCH',
        headers: {
          'Authorization': `Bearer ${process.env.FXRELAYER_API_KEY}`,
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'Idempotency-Key': id
        },
        body: JSON.stringify({ tp: newTp, intent_id: id }),
        signal: AbortSignal.timeout(15000)
      });
      return { res: r, data: await r.json().catch(() => null), intentId: id };
    };
    if (knownTicket) {
      let sent = await patchTp(sessionId, knownTicket);
      if ((sent.res.status === 404 || sent.res.status === 401) && resolved.request) {
        const reEnsured = await ensureFxSession(base44, resolved.request, resolved.entity, { forceProbe: true });
        if (reEnsured.ok) {
          sessionId = reEnsured.sessionId;
          sent = await patchTp(sessionId, knownTicket);
        }
      }
      if (!sent.res.ok) {
        return Response.json(
          { error: sent.data?.error?.message || `FXRelayer rejected the target change (${sent.res.status})`, intent_id: sent.intentId },
          { status: 502 }
        );
      }
      const echoed = num(sent.data?.data?.tp ?? sent.data?.tp ?? sent.data?.position?.tp ?? sent.data?.data?.position?.tp);
      if (samePrice(echoed, newTp)) {
        return Response.json({ confirmed: true, ticket: knownTicket, target_price: newTp, broker_tp: echoed, error: null });
      }
      let brokerTp = null;
      for (let i = 0; i < 8; i++) {
        await new Promise((r) => setTimeout(r, i === 0 ? 100 : 250));
        const after = await loadPositions(sessionId).catch(() => ({ list: null }));
        const again = Array.isArray(after.list)
          ? after.list.find((p) => String(ticketOf(p)) === knownTicket)
          : null;
        const tp = again ? num(again.tp) : null;
        if (tp != null) brokerTp = tp;
        if (samePrice(brokerTp, newTp)) break;
      }
      return Response.json({
        confirmed: samePrice(brokerTp, newTp),
        ticket: knownTicket,
        target_price: newTp,
        broker_tp: brokerTp,
        error: samePrice(brokerTp, newTp) ? null : 'The broker did not confirm the new target yet'
      });
    }

    let read = await loadPositions(sessionId);
    if (read.dead && resolved.request) {
      // The stored session expired mid-window — force a re-ensure and retry.
      const reEnsured = await ensureFxSession(base44, resolved.request, resolved.entity, { forceProbe: true });
      if (reEnsured.ok) {
        sessionId = reEnsured.sessionId;
        read = await loadPositions(sessionId);
      }
    }
    if (!Array.isArray(read.list)) {
      return Response.json(
        { error: read.dead ? 'Your FXRelayer session has expired and could not be reopened' : 'FXRelayer returned no positions list' },
        { status: 502 }
      );
    }
    const positions = read.list;

    const hasTicket = body?.ticket != null && String(body.ticket).length > 0;
    const target = hasTicket
      ? positions.find((p) => String(ticketOf(p)) === String(body.ticket))
      : positions.find((p) => matches(p, body || {}));
    if (!target) {
      return Response.json({ error: 'That position is not open on the broker' }, { status: 404 });
    }
    const ticket = ticketOf(target);
    if (!ticket) {
      return Response.json({ error: 'The broker did not report a ticket for this position' }, { status: 502 });
    }

    const intentId = crypto.randomUUID();
    const res = await fetch(`${FX_BASE}/sessions/${encodeURIComponent(sessionId)}/positions/${encodeURIComponent(String(ticket))}`, {
      method: 'PATCH',
      headers: {
        'Authorization': `Bearer ${process.env.FXRELAYER_API_KEY}`,
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Idempotency-Key': intentId
      },
      body: JSON.stringify({ tp: newTp, intent_id: intentId }),
      signal: AbortSignal.timeout(30000)
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      return Response.json(
        { error: data?.error?.message || `FXRelayer rejected the target change (${res.status})`, intent_id: intentId },
        { status: 502 }
      );
    }

    // Broker-side confirmation: read the position back until it holds the
    // new take profit.
    // Same as the stop: check the broker's own record from 200ms, ten times at
    // most, so a confirmation lands as soon as the broker holds the level.
    let brokerTp = null;
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 200));
      const after = await loadPositions(sessionId).catch(() => ({ list: null }));
      const again = Array.isArray(after.list)
        ? after.list.find((p) => String(ticketOf(p)) === String(ticket))
        : null;
      const tp = again ? num(again.tp) : null;
      if (tp != null) brokerTp = tp;
      if (samePrice(brokerTp, newTp)) break;
    }

    return Response.json({
      confirmed: samePrice(brokerTp, newTp),
      ticket,
      target_price: newTp,
      broker_tp: brokerTp,
      error: samePrice(brokerTp, newTp) ? null : 'The broker did not confirm the new target yet'
    });
  } catch (error) {
    const fault = actionFault(error, 'target change');
    console.log(`[setTargetTp] ${new Date().toISOString()} failed: ${fault.detail}`);
    return Response.json({ error: fault.error }, { status: fault.status });
  }
}