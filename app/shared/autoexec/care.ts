// ── Auto execution: looking after what is already open ──────────────────────
//
// Three jobs, in the order the pass runs them:
//
//   0. URGENT   — a position that could not be protected and could not be
//                 closed is retried on every pass, and the owner is told again
//                 once a minute until it is gone. Nothing is ever silent.
//   1. SWEEP    — every open position carrying this engine's own order comment
//                 must hold that signal's stop. Wrong or missing → fixed, or
//                 closed. A position without the comment is never touched.
//   2. BREAK-EVEN — Order A closed at TP1 → move Order B's stop to B's own
//                 entry. At most 20 tries, with backoff, then it stops and says
//                 so. A stop is never widened and a target is never moved.

import { TIMING, samePrice, stopIsWorse, legOfComment } from './config.ts';
import { readDeals, readPositions, readQuote, patchPosition, positionOf } from './broker.ts';
import { protectPosition, closeUntilGone, enginePositions, orderForComment } from './protect.ts';
import { alertOwner, urgentRepeatDue, urgentBucket } from './alerts.ts';
import { closingDealOf } from './match.ts';
import { decideBreakEven } from './breakeven.ts';

// ── 0. The standing emergency ───────────────────────────────────────────────
export async function handleUrgent(opts: {
  svc: any;
  sessionId: string;
  positions: any[];
  orders: any[];
  dry: boolean;
}) {
  const { svc, sessionId, positions, orders, dry } = opts;
  const out: any[] = [];
  for (const row of orders) {
    if (row.urgent_unprotected !== true) continue;
    const ticket = String(row.urgent_ticket || row.leg_b_ticket || row.leg_a_ticket || '');
    if (!ticket) continue;

    if (!positionOf(positions, ticket)) {
      await svc.entities.AutoExecOrder.update(row.id, {
        urgent_unprotected: false,
        urgent_note: 'The unprotected position is now closed — the emergency is over.',
      }).catch(() => {});
      await alertOwner(svc, {
        type: 'urgent_cleared',
        eventId: `${row.id}:urgent-cleared:${urgentBucket()}`,
        orderId: row.id,
        instrument: row.pair,
        title: `${row.pair} is closed`,
        body: 'The position that could not be protected is now closed. Nothing is exposed.',
      });
      out.push({ order: row.id, action: 'urgent_cleared' });
      continue;
    }

    if (dry) {
      out.push({ order: row.id, action: 'urgent_dry' });
      continue;
    }

    const res = await closeUntilGone(sessionId, ticket);
    if (res.closed) {
      await svc.entities.AutoExecOrder.update(row.id, {
        urgent_unprotected: false,
        urgent_note: 'The unprotected position was closed on a later attempt.',
        urgent_alert_at: new Date().toISOString(),
      }).catch(() => {});
      await alertOwner(svc, {
        type: 'urgent_cleared',
        eventId: `${row.id}:urgent-cleared:${urgentBucket()}`,
        orderId: row.id,
        instrument: row.pair,
        title: `${row.pair} is closed`,
        body: 'The position that could not be protected has now been closed by the engine.',
      });
      out.push({ order: row.id, action: 'urgent_closed' });
      continue;
    }

    if (urgentRepeatDue(row.urgent_alert_at)) {
      await alertOwner(svc, {
        type: 'unprotected',
        eventId: `${row.id}:urgent:${urgentBucket()}`,
        orderId: row.id,
        instrument: row.pair,
        urgent: true,
        title: `URGENT — ${row.pair} is unprotected`,
        body: `Ticket ${ticket} still has no confirmed stop and the close was refused (${res.error || 'no reason given'}). The engine keeps retrying.`,
      });
      await svc.entities.AutoExecOrder.update(row.id, { urgent_alert_at: new Date().toISOString() }).catch(() => {});
    }
    out.push({ order: row.id, action: 'urgent_retry', error: res.error });
  }
  return out;
}

// ── 1. The sweep ────────────────────────────────────────────────────────────
export async function sweepOwnPositions(opts: {
  svc: any;
  sessionId: string;
  positions: any[];
  orders: any[];
  dry: boolean;
}) {
  const { svc, sessionId, positions, orders, dry } = opts;
  const out: any[] = [];

  for (const pos of enginePositions(positions)) {
    const ticket = String(pos?.ticket ?? pos?.position ?? pos?.id ?? '');
    const comment = String(pos?.comment || '');
    const order = orderForComment(orders, comment);
    if (!ticket || !order) continue; // not this engine's, or nothing to judge it against

    const wanted = Number(order.stop_loss);
    if (!Number.isFinite(wanted) || wanted === 0) continue;
    if (!stopIsWorse(pos.sl, wanted, order.direction)) continue; // equal or tighter: leave it

    if (dry) {
      out.push({ ticket, action: 'dry_fix', wanted });
      continue;
    }

    const res = await protectPosition({
      sessionId,
      ticket,
      direction: String(order.direction),
      sl: wanted,
      tp: null,
      label: `Ticket ${ticket} (${order.pair})`,
      positions,
    });

    if (res.urgent) {
      await svc.entities.AutoExecOrder.update(order.id, {
        urgent_unprotected: true,
        urgent_ticket: ticket,
        urgent_note: res.note,
        urgent_alert_at: new Date().toISOString(),
      }).catch(() => {});
      await alertOwner(svc, {
        type: 'unprotected',
        eventId: `${order.id}:urgent:${urgentBucket()}`,
        orderId: order.id,
        instrument: order.pair,
        urgent: true,
        title: `URGENT — ${order.pair} is unprotected`,
        body: `${res.note} The engine keeps retrying.`,
      });
    } else if (res.ok) {
      await alertOwner(svc, {
        type: 'sweep_fixed',
        eventId: `${order.id}:sweep:${ticket}:${Math.floor(Date.now() / 300000)}`,
        orderId: order.id,
        instrument: order.pair,
        title: `${order.pair} stop checked`,
        body: res.note,
      });
    } else if (res.closed) {
      await alertOwner(svc, {
        type: 'sweep_closed',
        eventId: `${order.id}:sweep-closed:${ticket}`,
        orderId: order.id,
        instrument: order.pair,
        title: `${order.pair} closed`,
        body: res.note,
      });
    }
    out.push({ ticket, action: res.urgent ? 'urgent' : res.closed ? 'closed' : 'fixed', note: res.note });
  }
  return out;
}

// ── 1b. A trade is finished when both its tickets have gone ─────────────────
// Written once, so a settled trade stops costing a session on every pass.
export async function noteClosed(svc: any, orders: any[], positions: any[]) {
  for (const row of orders) {
    if (row.closed_at) continue;
    const tickets = [row.leg_a_ticket, row.leg_b_ticket].filter(Boolean).map(String);
    if (!tickets.length) continue;
    if (tickets.some((t) => positionOf(positions, t))) continue;
    await svc.entities.AutoExecOrder
      .update(row.id, { closed_at: new Date().toISOString() })
      .catch(() => {});
  }
}

// ── 1c. An interrupted pass ─────────────────────────────────────────────────
// A claim row is written BEFORE any order. If the pass that wrote it stopped
// before it could record the fill, the row would sit `pending` for ever and the
// signal would never trade again. After the stale window it is resolved by what
// the broker actually holds: an order under its comment becomes `sent` (and the
// sweep protects it), nothing at all becomes `failed` with the reason said out
// loud. One row stays one row.
export async function recoverPending(opts: {
  svc: any;
  orders: any[];
  positions: any[];
  nowMs: number;
}) {
  const { svc, orders, positions, nowMs } = opts;
  const out: any[] = [];
  for (const row of orders) {
    if (String(row.status) !== 'pending') continue;
    const created = Date.parse(String(row.created_at || row.created_date || '')) || 0;
    if (!created || nowMs - created < TIMING.claimStaleMs) continue;

    const prefix = String(row.comment || '');
    const mine = prefix ? (positions || []).filter((p) => String(p?.comment ?? '').startsWith(prefix)) : [];
    if (mine.length) {
      const a = mine.find((p) => legOfComment(p.comment) === 'a') || null;
      const b = mine.find((p) => legOfComment(p.comment) === 'b') || null;
      const ticketOf = (p: any) => String(p?.ticket ?? p?.position ?? p?.id ?? '');
      await svc.entities.AutoExecOrder.update(row.id, {
        status: 'sent',
        leg_a_ticket: a ? ticketOf(a) : null,
        leg_b_ticket: b ? ticketOf(b) : null,
        breakeven_status: b ? 'waiting' : 'skipped',
        breakeven_note: b ? 'Recovered after an interrupted pass — watching for TP1.' : 'One order only — nothing to move.',
        reason: 'An interrupted pass had placed these orders but had not recorded them. They were recovered from the broker’s own positions and are now managed.',
        processed_at: new Date().toISOString(),
      }).catch(() => {});
      await alertOwner(svc, {
        type: 'recovered',
        eventId: `${row.id}:recovered`,
        orderId: row.id,
        instrument: row.pair,
        title: `${row.pair} recovered`,
        body: `${mine.length} order(s) were found at the broker after an interrupted pass. They are being managed normally.`,
      });
      out.push({ order: row.id, action: 'recovered', legs: mine.length });
      continue;
    }

    // Nothing is at the broker, so nothing was filled: the claim is RELEASED
    // and the signal is entered on the next pass. Burying it as failed is how
    // a client ends up missing a trade the desk actually took.
    await svc.entities.AutoExecOrder.delete(row.id).catch(() => {});
    await alertOwner(svc, {
      type: 'released',
      eventId: `${row.id}:released`,
      orderId: row.id,
      instrument: row.pair,
      title: `${row.pair} — taking the signal now`,
      body: 'A pass was interrupted before this signal’s order was sent and the broker holds nothing for it. The claim was released so the trade is taken on the next pass.',
    });
    out.push({ order: row.id, action: 'released' });
  }
  return out;
}

// ── 2. Break-even ───────────────────────────────────────────────────────────
export async function manageBreakEven(opts: {
  svc: any;
  setting: any;
  sessionId: string;
  positions: any[];
  quotes: Map<string, any>;
  dry: boolean;
  orders: any[];
}) {
  const { svc, setting, sessionId, positions, quotes, dry, orders } = opts;
  const results: any[] = [];
  const buffer = Number(setting?.breakeven_buffer_points) || 0;
  let deals: any[] | null | undefined;

  // The desk tracker already records the moment a signal reaches TP1. That is
  // the second proof the trigger happened — it survives a relay history read
  // that comes back empty, and it survives the price pulling back off TP1 after
  // Order A closed there.
  const signalsById: Record<string, any> = {};
  const signalIds = [...new Set(orders.filter((o) => o.leg_b_ticket && o.signal_id).map((o) => String(o.signal_id)))];
  if (signalIds.length) {
    const page = await svc.entities.Signal
      .filter({ id: { $in: signalIds } }, { limit: signalIds.length })
      .catch(() => ({ items: [] }));
    for (const s of (Array.isArray(page) ? page : page?.items || [])) signalsById[String(s.id)] = s;
  }
  const tp1Reached = (order: any): boolean => {
    const s = signalsById[String(order.signal_id || '')];
    if (!s) return false;
    if (Number(s.best_tp) >= 1 || Number(s.peak_tp) >= 1) return true;
    return String(s.status || '').startsWith('tp');
  };

  for (const order of orders) {
    if (!order.leg_b_ticket) continue;
    const status = String(order.breakeven_status || '');
    if (status === 'done' || status === 'failed') continue;
    const tp1Hit = tp1Reached(order);
    // A row that was stood down earlier is looked at again the moment TP1 is
    // on the record: the earlier answer was reached without that proof.
    if (status === 'skipped' && !tp1Hit) continue;

    const nextTry = Date.parse(String(order.breakeven_next_try_at || '')) || 0;
    if (nextTry && Date.now() < nextTry) {
      results.push({ signal: order.signal_id, action: 'backoff' });
      continue;
    }

    const legA = positionOf(positions, order.leg_a_ticket);
    const legB = positionOf(positions, order.leg_b_ticket);

    let exit: { reason: string; price: number | null } | null = null;
    if (!legA && order.leg_a_ticket) {
      if (deals === undefined) deals = await readDeals(sessionId);
      exit = closingDealOf(deals || [], order.leg_a_ticket);
    }

    let quote: any = null;
    if (!legA && !exit) {
      const sym = String(order.broker_symbol || '');
      if (sym) {
        if (!quotes.has(sym)) quotes.set(sym, await readQuote(sessionId, sym));
        quote = quotes.get(sym);
      }
    }

    const decision = decideBreakEven({ order, legAOpen: Boolean(legA), legB, legAExit: exit, quote, buffer, tp1Hit });

    if (decision.action === 'done') {
      await svc.entities.AutoExecOrder
        .update(order.id, {
          breakeven_status: 'done',
          breakeven_price: decision.price,
          breakeven_at: new Date().toISOString(),
          breakeven_note: decision.reason,
        })
        .catch(() => {});
      results.push({ signal: order.signal_id, action: 'done' });
      continue;
    }
    if (decision.action === 'skip') {
      await svc.entities.AutoExecOrder
        .update(order.id, { breakeven_status: 'skipped', breakeven_note: decision.reason })
        .catch(() => {});
      results.push({ signal: order.signal_id, action: 'skipped', reason: decision.reason });
      continue;
    }
    if (decision.action === 'waiting' || decision.action === 'retry') {
      if (order.breakeven_note !== decision.reason || order.breakeven_status !== 'waiting') {
        await svc.entities.AutoExecOrder
          .update(order.id, { breakeven_status: 'waiting', breakeven_note: decision.reason })
          .catch(() => {});
      }
      results.push({ signal: order.signal_id, action: 'waiting' });
      continue;
    }

    // ── the move ────────────────────────────────────────────────────────────
    // Exactly once per pair: the intent id is minted and written on the row
    // BEFORE the patch, and every retry of the same move reuses it. A restart in
    // the middle of a move therefore repeats the same change, never a new one.
    const attempts = Number(order.breakeven_attempts || 0) + 1;
    if (attempts > TIMING.breakevenMaxAttempts) {
      await svc.entities.AutoExecOrder.update(order.id, {
        breakeven_status: 'failed',
        breakeven_note: `Break-even failed after ${TIMING.breakevenMaxAttempts} tries — Order B keeps its original stop and TP2. No stop was widened and no target was moved.`,
      }).catch(() => {});
      await alertOwner(svc, {
        type: 'breakeven_failed',
        eventId: `${order.id}:be-failed`,
        orderId: order.id,
        instrument: order.pair,
        title: `${order.pair} break-even failed`,
        body: `The broker refused the break-even move ${TIMING.breakevenMaxAttempts} times over a minute. Order B keeps its original stop and TP2 — nothing was widened.`,
      });
      results.push({ signal: order.signal_id, action: 'breakeven_failed' });
      continue;
    }

    if (dry) {
      await svc.entities.AutoExecOrder.update(order.id, {
        breakeven_status: 'waiting',
        breakeven_attempts: attempts,
        breakeven_note: `DRY RUN: would move Order B's stop to ${decision.price} (${decision.reason}).`,
      }).catch(() => {});
      results.push({ signal: order.signal_id, action: 'dry_move', price: decision.price });
      continue;
    }

    // B's own fill, recorded the first time it is readable — the row then keeps
    // the price the break-even stop was measured from.
    const bEntryNow = Number(legB?.open_price ?? legB?.price_open);
    const patchRow: any = { breakeven_status: 'moving', breakeven_attempts: attempts };
    if (Number.isFinite(bEntryNow) && bEntryNow > 0) patchRow.leg_b_entry = String(bEntryNow);
    if (!order.breakeven_intent_id) patchRow.breakeven_intent_id = crypto.randomUUID();
    if (order.breakeven_prev_sl == null && Number.isFinite(Number(legB?.sl))) patchRow.breakeven_prev_sl = Number(legB.sl);
    await svc.entities.AutoExecOrder.update(order.id, patchRow).catch(() => {});

    const intentId = String(patchRow.breakeven_intent_id || order.breakeven_intent_id);
    const patch = await patchPosition(sessionId, String(order.leg_b_ticket), { sl: decision.price }, intentId);
    const after = await readPositions(sessionId);
    const now = positionOf(after || [], order.leg_b_ticket);
    const confirmed = Boolean(now) && Number(now.sl) !== 0 && samePrice(now.sl, decision.price);

    if (confirmed) {
      await svc.entities.AutoExecOrder.update(order.id, {
        breakeven_status: 'done',
        breakeven_price: decision.price,
        breakeven_at: new Date().toISOString(),
        breakeven_attempts: attempts,
        breakeven_next_try_at: null,
        breakeven_note: decision.reason,
      }).catch(() => {});
      await alertOwner(svc, {
        type: 'breakeven_done',
        eventId: `${order.id}:be-done`,
        orderId: order.id,
        instrument: order.pair,
        title: `${order.pair} moved to break-even`,
        body: `Order B's stop is now at its own entry ${decision.price}. The rest of the trade is risk-free.`,
      });
      results.push({ signal: order.signal_id, action: 'done', price: decision.price });
      continue;
    }

    // Not confirmed: keep the same intent id and try again in 1.5 seconds. A stop
    // refused for being too close to the price becomes valid a moment later, so
    // the window is a full minute of quick retries rather than a long backoff.
    const waitMs = TIMING.breakevenBackoff[Math.min(attempts - 1, TIMING.breakevenBackoff.length - 1)];
    const note = !now
      ? 'Order B is no longer open — break-even not needed.'
      : `The broker has not taken Order B's stop at ${decision.price} yet (${patch.error || 'not confirmed'}). Try ${attempts} of ${TIMING.breakevenMaxAttempts}.`;
    await svc.entities.AutoExecOrder.update(order.id, {
      breakeven_status: now ? 'retrying' : 'skipped',
      breakeven_attempts: attempts,
      breakeven_note: note,
      breakeven_next_try_at: now ? new Date(Date.now() + waitMs).toISOString() : null,
    }).catch(() => {});
    results.push({ signal: order.signal_id, action: now ? 'retrying' : 'skipped', reason: note });
  }
  return results;
}