import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { memberTradeSession } from '../../shared/fxrelayer/memberTradeSession.ts';
import { shouldWriteSettleRow } from '../../shared/fxrelayer/swipeSession.ts';
import { recordSpeed } from '../../shared/trades/speed.ts';
import { FX_BASE, fxGet } from '../../shared/fxrelayer/urls.ts';
import { TERMINAL_INTENT_STATES as TERMINAL, POSITIVE_INTENT_STATES as POSITIVE, num, ticketOf, holdsLevel } from '../../shared/fxrelayer/fill.ts';

// The second half of a swipe — everything that follows the order.
//
// The order function answers the member the moment FXRelayer has accepted the
// order, so the trade is on screen straight away. This function then does the
// work that used to sit between the swipe and the screen: settle the intent
// until the broker's own state is terminal, read the fill back, attach a stop
// or target the fill did not carry, clear the signal's zone-exit marker and
// write the desk's speed record.
//
// It never places an order, never changes an existing level the fill already
// holds, and never cancels anything. The session is resolved here from the
// member's own account — the browser never hands over a session id.
//
// NOTE ON 502s: broker 502s are transient network flaps — never change code
// to handle them.

// The intent's own settle: read at once (the fill has usually already landed),
// then a short backoff. Never a fixed half-second wait — that was the single
// biggest wait in the old swipe.
const SETTLE_DELAYS = [0, 120, 180, 260, 400, 600, 900];

const holds = holdsLevel;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export default async function (req) {
  try {
    const body = await req.json().catch(() => ({}));
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) {
      return Response.json({ settled: false, error: 'Unauthorized' }, { status: 401 });
    }
    const apiKey = process.env.FXRELAYER_API_KEY;
    if (!apiKey) {
      return Response.json({ settled: false, error: 'FXRELAYER_API_KEY is not configured' }, { status: 500 });
    }
    const intentId = typeof body?.intent_id === 'string' ? body.intent_id : '';
    if (!intentId) {
      return Response.json({ settled: false, error: 'intent_id is required' }, { status: 400 });
    }

    // The member's own session, pinned to the account the order executed on.
    const who = await memberTradeSession(base44.asServiceRole, user, { accountId: body?.account_id ?? null });
    const sessionId = who.sessionId;
    if (!sessionId) {
      return Response.json(
        { settled: false, error: who.error || 'No warm broker session for your account' },
        { status: who.status ?? 503 },
      );
    }

    const side = body?.side === 'buy' || body?.side === 'sell' ? body.side : null;
    const volume = num(body?.volume);
    const sl = num(body?.sl) !== 0 ? num(body?.sl) : null;
    const tp = num(body?.tp) !== 0 ? num(body?.tp) : null;
    const brokerSymbolName = body?.broker_symbol ? String(body.broker_symbol) : (body?.symbol ? String(body.symbol) : null);
    const internalPair = String(body?.symbol || brokerSymbolName || '').toUpperCase();
    const signalId = typeof body?.signal_id === 'string' && body.signal_id ? body.signal_id : null;
    // The browser's own stamp, kept labelled — never used as a clock. The
    // desk now sends it as swipe_client_at; the older name still reads.
    const swipeClientRaw = typeof body?.swipe_client_at === 'string' ? body.swipe_client_at
      : typeof body?.swipe_received_at === 'string' ? body.swipe_received_at : null;
    const swipeReceivedAt = swipeClientRaw && Number.isFinite(Date.parse(swipeClientRaw))
      ? swipeClientRaw
      : null;
    const orderSentAt = typeof body?.order_sent_at === 'string' && !Number.isNaN(Date.parse(body.order_sent_at))
      ? body.order_sent_at
      : null;

    const startedAt = Date.now();
    const pollStartedAt = startedAt;
    let intentStatus = typeof body?.intent_status === 'string' ? body.intent_status : null;
    let ticket = body?.ticket != null ? body.ticket : null;
    let confirmedAt = null;
    let intentMs = null;

    for (let i = 0; i < SETTLE_DELAYS.length; i++) {
      if (i === 0 && TERMINAL.has(String(intentStatus || '').toLowerCase())) {
        confirmedAt = new Date().toISOString();
        break;
      }
      if (SETTLE_DELAYS[i]) await sleep(SETTLE_DELAYS[i]);
      const t = Date.now();
      try {
        const ir = await fxGet(`/sessions/${encodeURIComponent(sessionId)}/intents/${encodeURIComponent(intentId)}`, {
          headers: { 'Authorization': `Bearer ${apiKey}`, 'Accept': 'application/json' },
          signal: AbortSignal.timeout(8000),
        });
        // No such intent on the relay: polling it again cannot change that, so
        // the ticket/positions read below is what settles this trade.
        if (intentMs === null) intentMs = Date.now() - t;
        if (ir.status === 404) break;
        const inner = (await ir.json().catch(() => null))?.data ?? {};
        if (inner.intent_status) intentStatus = inner.intent_status;
        const fromResult = inner.result?.ticket ?? inner.result?.order_ticket;
        ticket = fromResult ?? inner.ticket ?? inner.order_ticket ?? inner.position ?? ticket;
      } catch {}
      if (TERMINAL.has(String(intentStatus || '').toLowerCase())) {
        if (!confirmedAt) confirmedAt = new Date().toISOString();
        break;
      }
    }
    if (!confirmedAt) confirmedAt = new Date().toISOString();
    const intentPollMs = Date.now() - pollStartedAt;

    // Read the fill back from the broker's own positions list, so the desk
    // shows what the broker actually holds. Two short retries only while the
    // fill is still landing.
    let positionsReadOk = false;
    const readPositions = async () => {
      const pr = await fxGet(`/sessions/${encodeURIComponent(sessionId)}/positions`, {
        headers: { 'Authorization': `Bearer ${apiKey}`, 'Accept': 'application/json' },
        signal: AbortSignal.timeout(10000),
      });
      const list = (await pr.json().catch(() => null))?.data?.positions;
      if (Array.isArray(list)) positionsReadOk = true;
      return Array.isArray(list) ? list : [];
    };

    let position = null;
    let positionsMs = null;
    for (const pause of [0, 150, 300]) {
      if (pause) await sleep(pause);
      const t = Date.now();
      try {
        const list = await readPositions();
        if (positionsMs === null) positionsMs = Date.now() - t;
        if (ticket != null) {
          position = list.find((p) => String(ticketOf(p)) === String(ticket)) || null;
        }
        if (!position && ticket == null && side && volume != null) {
          position = list.find((p) => {
            if (String(p.symbol || '').toUpperCase() !== String(brokerSymbolName || '').toUpperCase()) return false;
            const dir = p.type === 0 ? 'buy' : p.type === 1 ? 'sell' : String(p.type || '').toLowerCase();
            if (dir && dir !== side) return false;
            return Number(p.volume) === volume;
          }) || null;
        }
      } catch {}
      if (position) break;
    }

    // A stop and target must be ON the position, not merely in the request.
    // When the fill does not hold a level the order carried, it is sent as an
    // explicit modify for that same ticket and the position read back again.
    const attachStartedAt = Date.now();
    if (ticket != null && position && (!holds(position, 'sl', sl) || !holds(position, 'tp', tp))) {
      const patch = {};
      if (!holds(position, 'sl', sl)) patch.sl = sl;
      if (!holds(position, 'tp', tp)) patch.tp = tp;
      const fixIntent = crypto.randomUUID();
      try {
        const fr = await fetch(`${FX_BASE}/sessions/${encodeURIComponent(sessionId)}/positions/${encodeURIComponent(String(ticket))}`, {
          method: 'PATCH',
          headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Accept': 'application/json',
            'Content-Type': 'application/json',
            'Idempotency-Key': fixIntent,
          },
          body: JSON.stringify({ ...patch, intent_id: fixIntent }),
          signal: AbortSignal.timeout(20000),
        });
        const fd = await fr.json().catch(() => null);
        console.log(`[settle] ${new Date().toISOString()} levels attached ticket=${ticket} ${JSON.stringify(patch)} http=${fr.status} ${JSON.stringify(fd).slice(0, 160)}`);
      } catch (e) {
        console.log(`[settle] level attach failed ticket=${ticket}: ${e?.message || e}`);
      }
      for (let i = 0; i < 4; i++) {
        await sleep(400);
        try {
          const list2 = await readPositions();
          const again = list2.find((p) => String(ticketOf(p)) === String(ticket)) || null;
          if (again) {
            position = again;
            if (holds(again, 'sl', sl) && holds(again, 'tp', tp)) break;
          }
        } catch {}
      }
    }
    const attachMs = Date.now() - attachStartedAt;

    // The swipe went through — clear the zone-exit marker so the signal's next
    // exit starts a fresh return window.
    if (signalId) {
      try {
        const page = await base44.asServiceRole.entities.ZoneGate.filter({ key: signalId }, { limit: 1 });
        const row = (page?.items ?? page ?? [])[0];
        if (row) await base44.asServiceRole.entities.ZoneGate.delete(row.id);
      } catch {}
    }

    const broker = position
      ? {
          ticket: ticketOf(position),
          symbol: position.symbol ?? brokerSymbolName,
          volume: position.volume ?? null,
          sl: position.sl || null,
          tp: position.tp || null,
          open_price: position.open_price ?? position.price_open ?? null,
          profit: Number.isFinite(Number(position.profit)) ? Number(position.profit) : null,
        }
      : null;

    const slMatches = sl === null || (broker?.sl != null && Math.abs(Number(broker.sl) - sl) < 1e-4);
    const tpMatches = tp === null || (broker?.tp != null && Math.abs(Number(broker.tp) - tp) < 1e-4);
    const confirmed = Boolean(broker && broker.volume != null && slMatches && tpMatches);

    // ── One clock ──────────────────────────────────────────────────────────
    // Every figure below is measured from the moment the SERVER received the
    // swipe (swipe_att, handed over by the order call), never from the
    // browser's stamp. The browser's stamp is kept beside them, labelled, with
    // its gap to the receipt — so the two clocks can be compared, not mixed.
    const answerAt = (() => {
      const iso = typeof body?.broker_answer_at === 'string' ? body.broker_answer_at : '';
      return Number.isFinite(Date.parse(iso)) ? iso : null;
    })();
    const swipeServerAt = (() => {
      const iso = typeof body?.swipe_server_at === 'string' ? body.swipe_server_at : '';
      return Number.isFinite(Date.parse(iso)) ? iso : null;
    })();
    const baseMs = swipeServerAt ? Date.parse(swipeServerAt) : null;
    const legs = (iso: string | null) =>
      baseMs && iso && Number.isFinite(Date.parse(iso)) ? Date.parse(iso) - baseMs : null;
    const answerMs = legs(answerAt);
    const fillMs = legs(confirmedAt);
    const screenMs = legs(typeof body?.screen_shown_at === 'string' ? body.screen_shown_at : null);
    const gate = body?.gate && typeof body.gate === 'object' ? body.gate : {};
    const errorText = confirmed
      ? null
      : broker
        ? 'the fill did not carry the requested stop / target'
        : 'the broker did not confirm the fill';

    // ── The hand-back ──────────────────────────────────────────────────────
    // The trade record is corrected HERE, by the server. The desk's copy of
    // this reply is only a convenience: a lost or delayed reply used to leave
    // a trade reading "placed · confirming" after the broker had answered.
    // The write is retried once, and if it still fails the reply says so.
    let record: any = null;
    try {
      if (typeof body?.trade_id === 'string' && body.trade_id) {
        record = await base44.asServiceRole.entities.AutoCopyOrder.get(body.trade_id).catch(() => null);
      }
      if (!record) {
        const page = await base44.asServiceRole.entities.AutoCopyOrder.filter({ intent_id: intentId }, { limit: 1 });
        record = (page?.items ?? page ?? [])[0] || null;
      }
    } catch {}
    const ticketNow = broker?.ticket ?? ticket ?? null;
    let recordPatch: Record<string, any> | null = null;
    let recordError: string | null = null;
    let ticketSavedAt: string | null = null;
    if (record) {
      if (String(record.status || '') === 'closed') {
        // Closed by the member in the meantime: the closing state stands and
        // only a missing ticket is filled in.
        if (!record.broker_ticket && ticketNow != null) recordPatch = { broker_ticket: String(ticketNow) };
      } else if (broker) {
        const parts = [];
        if (broker.volume != null) parts.push(`${broker.volume} lots`);
        if (broker.sl != null) parts.push(`SL ${broker.sl}`);
        if (broker.tp != null) parts.push(`TP ${broker.tp}`);
        recordPatch = {
          status: 'sent',
          message: confirmed
            ? `Broker confirmed · ${parts.join(' · ')}`
            : `Broker holds the position · requested SL/TP not confirmed`,
          ...(ticketNow != null ? { broker_ticket: String(ticketNow) } : {}),
          ...(broker.volume != null ? { volume: broker.volume } : {}),
          ...(broker.open_price != null ? { entry_min: broker.open_price, entry_max: broker.open_price } : {}),
          ...(answerAt ? { broker_confirmed_at: answerAt } : {}),
          ...(answerMs != null ? { confirm_latency_ms: answerMs } : {}),
        };
      } else if (positionsReadOk && !POSITIVE.has(String(intentStatus || '').toLowerCase())) {
        // The broker's positions were read, this trade is not among them and
        // the intent itself does not claim a fill: it was not filled.
        // Corrected plainly, never left standing as placed.
        recordPatch = {
          status: 'failed',
          message: `Not filled · ${errorText}`,
          ...(answerAt ? { broker_confirmed_at: answerAt } : {}),
          ...(answerMs != null ? { confirm_latency_ms: answerMs } : {}),
        };
      } else {
        // Either the positions could not be read at all, or the intent says it
        // was filled and the broker no longer shows it. Neither is proof of a
        // miss — the trade keeps its state and the card says what is known.
        recordPatch = {
          status: 'sent',
          message: positionsReadOk
            ? 'Placed · the broker no longer shows this position — re-checking'
            : 'Placed · confirming fill — the broker could not be read yet, re-checking',
        };
      }
      if (recordPatch) {
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            await base44.asServiceRole.entities.AutoCopyOrder.update(record.id, recordPatch);
            ticketSavedAt = new Date().toISOString();
            recordError = null;
            break;
          } catch (e: any) {
            recordError = String(e?.message || e).slice(0, 160);
            if (attempt === 0) await sleep(200);
          }
        }
      }
    }

    // ── A repeat settle never becomes a protection failure ──────────────────
    // The desk settles one fill more than once: a lost reply is retried, a
    // record write it reported as failed is retried, and a trade with no ticket
    // yet is re-checked 15 seconds later. A repeat has no fresh fill to confirm,
    // so `confirmed` is false and the row used to be written as "the fill did
    // not carry the requested stop / target" for a position that had been
    // protected all along. Once a ticket already has a confirmed settle row, a
    // later settle for that same ticket writes nothing. A first settle is judged
    // exactly as before.
    const repeatTicket = ticketNow != null ? String(ticketNow) : null;
    let alreadyConfirmed = false;
    if (!confirmed && repeatTicket) {
      const prior = await base44.asServiceRole.entities.TradeSpeed
        .filter({ ticket: repeatTicket, kind: 'open', result: 'filled' }, { limit: 5 })
        .catch(() => ({ items: [] }));
      alreadyConfirmed = ((prior?.items ?? prior ?? []) as any[]).some((r) => !r.detail);
    }
    const writeRow = shouldWriteSettleRow({ confirmed, alreadyConfirmed });

    const steps = {
      clock: 'server',
      swipe_browser_at: swipeReceivedAt,
      swipe_server_at: swipeServerAt,
      browser_gap_ms: baseMs && swipeReceivedAt && Number.isFinite(Date.parse(swipeReceivedAt)) ? baseMs - Date.parse(swipeReceivedAt) : null,
      client_offset_ms: Number.isFinite(Number(body?.client_clock_offset_ms)) ? Number(body.client_clock_offset_ms) : null,
      entitlement_ms: gate.entitlement_ms ?? null,
      gate_ms: gate.gate_ms ?? null,
      quote_ms: gate.quote_ms ?? null,
      order_sent_ms: legs(orderSentAt),
      broker_answer_ms: answerMs,
      screen_shown_ms: screenMs,
      intent_poll_ms: intentPollMs,
      intent_first_read_ms: intentMs,
      positions_read_ms: positionsMs,
      level_attach_ms: attachMs,
      ticket_saved_ms: legs(ticketSavedAt),
      fill_confirmed_ms: fillMs,
      settle_total_ms: Date.now() - startedAt,
      total_ms: fillMs,
    };

    // The desk's timing record for this swipe: the headline is what the member
    // waits for — the swipe to the broker's answer — and every leg behind it
    // is kept in steps, all on the server clock.
    if (writeRow) await recordSpeed(base44.asServiceRole, {
      kind: 'open',
      result: broker ? 'filled' : 'failed',
      latency_ms: answerMs ?? fillMs ?? 0,
      instrument: internalPair,
      member: user,
      intent_id: intentId,
      trade_id: record?.id ?? null,
      ticket: broker?.ticket ?? null,
      sent_at: swipeServerAt ?? swipeReceivedAt,
      confirmed_at: answerAt ?? confirmedAt,
      detail: confirmed
        ? null
        : positionsReadOk
          ? errorText
          : 'The broker could not be read — the trade stays placed and is re-checked',
      steps,
    });

    console.log(`[settle] ${new Date().toISOString()} intent=${String(intentStatus)} ticket=${broker?.ticket ?? ticket ?? 'none'} confirmed=${confirmed} — answer=${answerMs ?? 'n/a'}ms fill=${fillMs ?? 'n/a'}ms poll=${intentPollMs}ms positions=${positionsMs ?? 'n/a'}ms attach=${attachMs}ms record=${ticketSavedAt ? legs(ticketSavedAt) : 'not written'}${recordError ? ` (${recordError})` : ''} settle=${Date.now() - startedAt}ms`);

    return Response.json({
      settled: true,
      record_patch: recordPatch,
      record_error: recordError,
      trade_id: record?.id ?? null,
      steps,
      swipe_to_answer_ms: answerMs,
      broker_answer_at: answerAt,
      swipe_server_at: swipeServerAt,
      intent_status: intentStatus,
      ticket: ticket ?? null,
      confirmed,
      repeat_settle: !writeRow,
      position: broker,
      error: confirmed
        ? null
        : broker
          ? 'Broker fill did not carry the requested stop-loss / take-profit'
          : positionsReadOk
            ? 'The broker did not confirm the fill'
            : 'The broker could not be read — the trade stays placed and is re-checked',
      swipe_received_at: swipeReceivedAt,
      order_sent_at: orderSentAt,
      order_sent_latency_ms: legs(orderSentAt),
      broker_confirmed_at: answerAt ?? confirmedAt,
      confirm_latency_ms: answerMs,
      legs: steps,
    });
  } catch (error) {
    const detail = String(error?.message || error).slice(0, 200);
    console.log(`[settle] ${new Date().toISOString()} failed: ${detail}`);
    return Response.json({ settled: false, error: `Order settle failed: ${detail}` }, { status: 500 });
  }
}