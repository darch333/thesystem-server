// ── Auto execution: one outcome row per signal, and the order placement ─────
//
// A signal gets EXACTLY ONE row for its whole life:
//   waiting → (missed | skipped | failed | sent | dry_run)
// The waiting row is updated in place, and when the signal is claimed it is
// folded into the claim row. Nothing is ever written twice for one signal.
//
// The claim row is written BEFORE any order leaves, and the earliest row for a
// signal wins — so two overlapping passes can never place two pairs.

import {
  OWNER_USER_ID,
  LOT_SIZE,
  DEFAULT_MAX_SIGNAL_AGE_MIN,
  DEFAULT_MAX_SPREAD_PCT,
  TIMING,
  commentOf,
  commentPrefixOf,
  waitingKeyFor,
} from './config.ts';
import { decideEntry, fingerprintOf, fingerprintKey, signalKeyOf } from './decide.ts';
import { sendOrder, readPositions, readQuote, positionOf, positionsWithPrefix } from './broker.ts';
import { protectPosition } from './protect.ts';
import { alertOwner, urgentBucket } from './alerts.ts';
import { evaluateLimits } from './limits.ts';
import { DAILY_HALT_REASON } from './dailyStop.ts';
import { channelOffReason } from './channels.ts';
import { resolveBrokerSymbol } from '../fxrelayer/symbolResolve.ts';
import { isMarketClosedAt } from '../market/hours.ts';
import { pageOf, channelLabel } from './store.ts';

export interface PassCtx {
  svc: any;
  setting: any;
  sessionId: string;
  account: any;
  positions: any[];
  quotes: Map<string, any>;
  dry: boolean;
  ledger: any;
  nowMs: number;
  openCount: number;
  sent: number;
}

export function planLegs(signal: any) {
  // One order only: 0.01 lot aimed at TP1 (TP2 only when the signal has no TP1).
  const tp1 = Number(signal?.tp1);
  const tp2 = Number(signal?.tp2);
  const tp = Number.isFinite(tp1) && tp1 > 0 ? tp1 : Number.isFinite(tp2) && tp2 > 0 ? tp2 : null;
  return [{ leg: 'A', tp, volume: LOT_SIZE }];
}

export function dryKeyFor(signalId: string): string {
  return `autoexec:dry:${signalKeyOf(signalId)}`;
}

// One idempotency key per leg, minted before anything is sent and reused on every
// attempt at the same leg of the same signal.
export function intentIdFor(signalId: string, leg: string, attempt = 0): string {
  const suffix = attempt > 0 ? `-${attempt}` : '';
  return `ae-${signalId}-${String(leg).toLowerCase()}${suffix}`.slice(0, 64);
}

export function keysFor(signal: any, dry: boolean) {
  const fp = fingerprintKey(fingerprintOf(signal));
  return dry
    ? { key: dryKeyFor(signal.id), fp: `${fp}:dry` }
    : { key: signalKeyOf(signal.id), fp };
}

// The zone as the signal itself states it. A waiting row is written before any
// price is judged, so without this its zone read as blank on the panel and in the
// log — the one field a person needs to see why it is waiting.
function zoneOfSignal(signal: any) {
  const a = Number(signal?.entry_min);
  const b = Number(signal?.entry_max);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return { lo: null, hi: null };
  return { lo: Math.min(a, b), hi: Math.max(a, b) };
}

function baseRow(signal: any, internal: string, brokerSymbol: string | null, decision: any, key: string) {
  const fingerprint = fingerprintOf(signal);
  const stated = zoneOfSignal(signal);
  return {
    owner_user_id: OWNER_USER_ID,
    signal_id: signal.id,
    signal_key: key,
    fingerprint,
    fingerprint_key: fingerprintKey(fingerprint),
    pair: internal,
    broker_symbol: brokerSymbol,
    direction: signal.direction,
    entry_price: decision?.price ?? null,
    zone_lo: decision?.lo ?? stated.lo,
    zone_hi: decision?.hi ?? stated.hi,
    stop_loss: Number(signal?.stop_loss) || null,
    tp1: Number(signal?.tp1) || null,
    tp2: null,
    comment: commentPrefixOf(signal.id),
    signal_created_at: signal.created_date ?? null,
  };
}

// The waiting outcome: one row, its reason updated in place. Its key is not the
// claim key, so it can never look like a signal that was already entered.
export async function noteWaiting(svc: any, signal: any, existing: any, reason: string, extra: any = {}) {
  if (existing?.id) {
    if (String(existing.reason || '') === reason) return existing;
    const patch: any = { reason, ...extra };
    await svc.entities.AutoExecOrder.update(existing.id, patch).catch(() => {});
    return { ...existing, ...patch };
  }
  try {
    return await svc.entities.AutoExecOrder.create({
      ...baseRow(signal, String(signal.pair || '').toUpperCase(), extra.broker_symbol ?? null, null, waitingKeyFor(signal.id)),
      status: 'waiting',
      reason,
      ...extra,
    });
  } catch {
    return null;
  }
}

// The final outcome. A waiting row is turned into it.
export async function noteFinal(
  svc: any,
  signal: any,
  keys: { key: string; fp: string },
  internal: string,
  brokerSymbol: string | null,
  status: 'missed' | 'skipped' | 'failed',
  reason: string,
  extra: any = {},
  waitingRow: any = null,
) {
  const patch: any = {
    signal_key: keys.key,
    fingerprint_key: keys.fp,
    status,
    reason,
    processed_at: new Date().toISOString(),
    ...extra,
  };
  if (waitingRow?.id) {
    await svc.entities.AutoExecOrder.update(waitingRow.id, patch).catch(() => {});
    return { ...waitingRow, ...patch };
  }
  try {
    return await svc.entities.AutoExecOrder.create({
      ...baseRow(signal, internal, brokerSymbol, null, keys.key),
      status,
      reason,
      processed_at: new Date().toISOString(),
      ...extra,
    });
  } catch {
    return null;
  }
}

// Written before anything is sent. The earliest row wins.
async function claim(svc: any, row: any) {
  try {
    const created = await svc.entities.AutoExecOrder.create({
      ...row,
      status: 'pending',
      reason: 'Claimed before any order was sent.',
    });
    const page = await svc.entities.AutoExecOrder.filter(
      { signal_key: row.signal_key },
      { sort: 'created_date', limit: 5 },
    );
    const rows = pageOf(page);
    if (rows.length && rows[0].id !== created.id) {
      await svc.entities.AutoExecOrder.delete(created.id).catch(() => {});
      return null;
    }
    return created;
  } catch {
    return null;
  }
}

// One leg: sent, and on an unknown answer reconciled against the broker's own
// positions by the signal key in the order comment — never resent.
// The broker answers an order as soon as the intent is accepted, and the
// position itself lands a moment later — so the answer often carries no ticket.
// The ticket is then read from the broker's own positions, matched on this
// engine's comment and the leg letter, which is what break-even and the sweep
// need to name. Bounded: five looks, 400 ms apart.
// The comment this engine put on a leg: the signal key, then 'a' or 'b', then
// whatever the relay appends after its own '~' token.
function commentMatches(comment: any, want: string): boolean {
  const c = String(comment ?? '');
  if (!c.startsWith(want)) return false;
  const rest = c.slice(want.length);
  return rest === '' || rest.startsWith('~');
}

// The broker answers an order as soon as the intent is accepted, and the
// position itself lands a moment later — so the answer often carries no ticket.
// The ticket is then read from the broker's own positions, ONCE for both legs
// together (five looks, 250 ms apart), matched on this engine's comment and the
// leg letter. One read serves both tickets instead of a loop per leg.
async function resolveTickets(sessionId: string, signalId: string, legs: any[]) {
  const need = legs.filter((l) => l.ok && !l.ticket);
  if (!need.length) return;
  for (let i = 0; i < 5; i += 1) {
    const list = (await readPositions(sessionId)) || [];
    for (const leg of need) {
      if (leg.ticket) continue;
      const want = `${commentPrefixOf(signalId)}${leg.leg === 'A' ? 'a' : 'b'}`;
      const hit = list.find((p) => commentMatches(p?.comment, want));
      const ticket = hit ? (hit.ticket ?? hit.position ?? hit.id) : null;
      if (ticket != null && String(ticket)) leg.ticket = String(ticket);
    }
    if (!need.some((l) => !l.ticket)) return;
    if (i < 4) await sleep(250);
  }
}

async function placeLeg(
  sessionId: string,
  signal: any,
  leg: any,
  brokerSymbol: string,
  stopLoss: any,
  attempt = 0,
) {
  const intentId = leg.intent_id || intentIdFor(signal.id, leg.leg, attempt);
  const sl = Number(stopLoss);
  const res = await sendOrder(sessionId, {
    symbol: brokerSymbol,
    side: String(signal.direction),
    volume: LOT_SIZE,
    sl: Number.isFinite(sl) ? sl : null,
    tp: leg.tp,
    intentId,
    comment: commentOf(signal.id, leg.leg === 'A' ? 'a' : 'b'),
  });
  if (res.outcome === 'ok') {
    // The ticket is resolved once, for both legs together, by resolveTickets.
    return { ...leg, ticket: res.ticket ? String(res.ticket) : null, intent_id: intentId, ok: true };
  }
  if (res.outcome === 'unknown') {
    const prefix = `${commentPrefixOf(signal.id)}${leg.leg === 'A' ? 'a' : 'b'}`;
    const found = positionsWithPrefix((await readPositions(sessionId)) || [], prefix)[0] || null;
    if (found) {
      return { ...leg, ticket: found.ticket ?? found.position ?? found.id, intent_id: intentId, ok: true, reconciled: true };
    }
    return {
      ...leg,
      ok: false,
      unknown: true,
      error: `Order ${leg.leg} returned no answer and no matching position exists at the broker — it was not resent.`,
    };
  }
  return { ...leg, ok: false, error: res.error || `Order ${leg.leg} was rejected.` };
}

async function quoteNow(ctx: PassCtx, brokerSymbol: string) {
  if (ctx.quotes.has(brokerSymbol)) return ctx.quotes.get(brokerSymbol);
  const q = brokerSymbol ? await readQuote(ctx.sessionId, brokerSymbol) : null;
  ctx.quotes.set(brokerSymbol, q);
  return q;
}

// ── One signal, all the way through ─────────────────────────────────────────
export async function enterSignal(signal: any, internal: string, resolution: any, ctx: PassCtx) {
  const { svc, ledger, sessionId, dry } = ctx;
  const keys = keysFor(signal, dry);
  const waiting = ledger.waitingFor(signal.id);
  const brokerSymbol = String(resolution.brokerSymbol || '');
  // How long it took the engine to look at this signal at all, kept on its row so
  // the delay can be read back instead of estimated. Nothing decides on it.
  if (ctx.timings) {
    const posted = Date.parse(String(signal?.created_date || '')) || 0;
    ctx.timings.looked_at = new Date().toISOString();
    if (posted) ctx.timings.saved_to_look_ms = Math.max(0, Date.now() - posted);
  }
  // The desk channel this signal arrived from, named in every alert it raises, so
  // the owner is told which channel posted it without opening the app. Read the
  // first time a message actually needs it — never in front of the decision — and
  // blank when the channel has no name, never invented.
  let channel: string | null = null;
  const said = async (text: string) => {
    if (channel === null) channel = await channelLabel(svc, signal?.channel).catch(() => '');
    return channel ? `${text} · channel ${channel}` : text;
  };

  // Already claimed, by this pass or an earlier one. Nothing more is written
  // for it — a claim is only ever freed by the recovery step, so a signal can
  // never end up with a claim row and a waiting row at the same time.
  if ((dry ? ledger.dryKeys : ledger.signalKeys).has(keys.key)) {
    return { signal: signal.id, action: 'already_claimed' };
  }

  // The daily -5% stop is on for today: a new signal is refused on EVERY path —
  // Stream, Watch, Catch-Up, On Signal and the sweep all come through here — and
  // it is marked decided, so no later pass retries it. Nothing is read for it,
  // not even a price. The halt lifts by itself at midnight Irish time.
  if (ctx?.halt?.on) {
    const row = await noteFinal(
      svc,
      signal,
      keys,
      internal,
      brokerSymbol || null,
      'skipped',
      DAILY_HALT_REASON,
      {},
      waiting,
    );
    return { signal: signal.id, action: 'skipped', reason: DAILY_HALT_REASON, order_id: row?.id ?? null };
  }

  // The owner's channel switch for this signal's topic. This is the ONE place a
  // new trade can open — Stream, Watch, Catch-Up, On Signal and the sweep all
  // come through here — so the check cannot be bypassed by a second route.
  //
  // OFF means no trade is opened for this signal, and it is marked decided, so
  // no later pass retries it. Nothing is read for it, not even a price. A signal
  // with no recorded topic is not affected and runs exactly as before. It only
  // ever stops an ENTRY: nothing below this line manages a trade, and every
  // break-even, stop move, target, reply-close and the daily limit work on open
  // trades whatever the switches say.
  const channelOff = channelOffReason(ctx?.setting, signal);
  if (channelOff) {
    const row = await noteFinal(svc, signal, keys, internal, brokerSymbol || null, 'skipped', channelOff, {}, waiting);
    return { signal: signal.id, action: 'skipped', reason: channelOff, order_id: row?.id ?? null };
  }

  // Two different signals are ALWAYS two different pairs — even with the same
  // instrument, direction, zone, stop and targets. The fingerprint is kept on the
  // row for the record, but only the identical signal (its own claim key, its own
  // intent ids) is ever a duplicate. Nothing here stands a signal down for
  // looking like an earlier one.

  const quote: any = await quoteNow(ctx, brokerSymbol);

  if (!quote) {
    const reason = 'No live price from the dedicated account right now.';
    await noteWaiting(svc, signal, waiting, reason, { broker_symbol: brokerSymbol || null });
    await alertOwner(svc, {
      type: 'no_live_price',
      eventId: `${signal.id}:no-price`,
      instrument: internal,
      title: `${internal} — no live price`,
      body: await said('The engine could not read a price on its own account, so it did not enter. It keeps trying.'),
    });
    return { signal: signal.id, action: 'waiting', reason };
  }

  const decision = decideEntry(signal, quote, {
    maxAgeMinutes: Number(ctx.setting?.max_signal_age_minutes) || DEFAULT_MAX_SIGNAL_AGE_MIN,
    maxSpreadPct: Number(ctx.setting?.max_spread_pct) || DEFAULT_MAX_SPREAD_PCT,
    marketClosed: isMarketClosedAt(internal, ctx.nowMs, resolution.klass),
    nowMs: ctx.nowMs,
  });
  // The row's own clock: the price was in hand and the decision is being made.
  if (ctx.timings) {
    ctx.timings.decided_at = new Date().toISOString();
    ctx.timings.price_from_stream = Boolean(quote?.warm);
  }

  // Waiting: one row, its reason kept up to date.
  if (decision.action === 'wait' || decision.action === 'blocked') {
    const category = decision.action === 'wait'
      ? 'zone'
      : /spread/i.test(decision.reason) ? 'spread' : /closed/i.test(decision.reason) ? 'closed' : 'blocked';
    await noteWaiting(svc, signal, waiting, decision.reason, {
      broker_symbol: brokerSymbol || null,
      entry_price: decision.price ?? null,
      quote_bid: quote.bid ?? null,
      quote_ask: quote.ask ?? null,
      // The row's own clock, so a waiting signal shows when the engine first
      // looked at it and how long after it was posted.
      ...(ctx.timings ? { timings: { ...ctx.timings } } : {}),
    });
    await alertOwner(svc, {
      type: category === 'zone' ? 'waiting' : category,
      eventId: `${signal.id}:wait:${category}`,
      instrument: internal,
      title: `${internal} ${String(signal.direction).toUpperCase()} — ${category === 'zone' ? 'waiting for the zone' : category}`,
      body: await said(decision.reason),
    });
    return { signal: signal.id, action: 'waiting', reason: decision.reason };
  }

  if (decision.action === 'missed' || decision.action === 'skip') {
    const row = await noteFinal(
      svc, signal, keys, internal, brokerSymbol || null,
      decision.action === 'missed' ? 'missed' : 'skipped',
      decision.reason,
      { entry_price: decision.price ?? null, quote_bid: quote.bid ?? null, quote_ask: quote.ask ?? null },
      waiting,
    );
    await alertOwner(svc, {
      type: decision.action,
      eventId: `${signal.id}:outcome`,
      orderId: row?.id,
      instrument: internal,
      title: `${internal} ${String(signal.direction).toUpperCase()} — ${decision.action}`,
      body: await said(decision.reason),
    });
    // One word for one outcome: every other skip in this engine reports
    // 'skipped', so a decision skip does too — 'missed' stays its own answer.
    return { signal: signal.id, action: decision.action === 'missed' ? 'missed' : 'skipped', reason: decision.reason };
  }

  // ── Enter ────────────────────────────────────────────────────────────────
  const limits = evaluateLimits({
    setting: ctx.setting,
    account: ctx.account,
    openPositions: ctx.openCount,
  });
  if (!limits.ok) {
    const row = await noteFinal(
      svc, signal, keys, internal, brokerSymbol || null, 'skipped', limits.reason,
      { entry_price: decision.price ?? null, quote_bid: quote.bid ?? null, quote_ask: quote.ask ?? null },
      waiting,
    );
    await alertOwner(svc, {
      type: 'limit',
      eventId: `${signal.id}:limit`,
      orderId: row?.id,
      instrument: internal,
      title: `${internal} — not taken (limit)`,
      body: await said(limits.reason),
    });
    return { signal: signal.id, action: 'skipped', reason: limits.reason };
  }

  const legs = planLegs(signal);
  // Both legs' idempotency keys are minted and written onto the claim row BEFORE
  // anything is sent, so a duplicate trigger — a second browser, a retried
  // workflow, a restart — can never place a second pair: the broker refuses a
  // repeated intent and the row already holds both.
  const planned = legs.map((l) => ({ ...l, intent_id: intentIdFor(signal.id, l.leg, 0) }));
  const created = await claim(svc, {
    ...baseRow(signal, internal, brokerSymbol || null, decision, keys.key),
    legs: planned,
  });
  if (!created) return { signal: signal.id, action: 'already_claimed' };
  if (waiting?.id) await svc.entities.AutoExecOrder.delete(waiting.id).catch(() => {});
  // The next signal in THIS pass must see this one as taken, or two passes in
  // one batch could both act on the same signal.
  ledger.rows.push({
    id: created.id,
    signal_id: signal.id,
    signal_key: keys.key,
    fingerprint_key: keys.fp,
    status: 'pending',
    comment: commentPrefixOf(signal.id),
    pair: internal,
    direction: signal.direction,
    stop_loss: Number(signal.stop_loss) || null,
  });

  const stopLoss = Number(signal.stop_loss);

  if (dry) {
    const planText = legs
      .map((l) => `${l.volume} lots ${String(signal.direction).toUpperCase()} ${internal} at market, stop ${stopLoss}${l.tp != null ? `, target ${l.tp}` : ''}`)
      .join(' + ');
    await svc.entities.AutoExecOrder.update(created.id, {
      status: 'dry_run',
      legs,
      reason: legs.length === 1
        ? `DRY RUN: would place one order aimed at TP1 — ${planText}.`
        : `DRY RUN: would place two orders — ${planText}.`,
      breakeven_status: legs.length > 1 ? 'waiting' : 'skipped',
      breakeven_note: legs.length > 1
        ? 'DRY RUN: would move Order B to break-even at its own entry once Order A closes at TP1.'
        : 'One order only (aimed at TP1), so there is no Order B to move.',
      entry_price: decision.price ?? null,
      quote_bid: quote.bid ?? null,
      quote_ask: quote.ask ?? null,
      processed_at: new Date().toISOString(),
    }).catch(() => {});
    ctx.openCount += legs.length;
    await alertOwner(svc, {
      type: 'dry_run',
      eventId: `${created.id}:dry`,
      orderId: created.id,
      instrument: internal,
      title: `DRY RUN — ${internal} ${String(signal.direction).toUpperCase()}`,
      body: `Would place ${legs.length} order(s) of ${LOT_SIZE} lots at market, stop ${stopLoss}, targets ${legs.map((l) => l.tp ?? '—').join(' / ')}. Nothing was sent.`,
    });
    return { signal: signal.id, action: 'dry_run', legs };
  }

  // ── LIVE ─────────────────────────────────────────────────────────────────
  // Both orders go out AT THE SAME TIME — two market orders on one price, never
  // one after the other. Their intent ids were already written on the claim row,
  // so a duplicate trigger cannot place a second pair.
  if (ctx.timings) ctx.timings.orders_sent_at = new Date().toISOString();
  const outcomes = await Promise.all(
    planned.map((leg) => placeLeg(sessionId, signal, leg, brokerSymbol, stopLoss)),
  );
  // ── Each leg's own result, the moment the broker answers ─────────────────
  // Written BEFORE the protection sweep and before anything else can fail. A pass
  // that dies between the two orders therefore leaves a row that says exactly what
  // filled, with the broker's own confirmation time as the placed time — instead
  // of a row stuck on its plan until a much later reconcile. The intent ids were
  // already on the row, so nothing can be placed twice.
  const confirmedAt = new Date().toISOString();
  const legsNow = planned.map((l, i) => {
    const o = outcomes[i] || null;
    return {
      ...l,
      ok: Boolean(o?.ok),
      ticket: o?.ticket ? String(o.ticket) : null,
      intent_id: (o as any)?.intent_id || l.intent_id,
      confirmed_at: o?.ok ? confirmedAt : null,
      error: o?.ok ? null : ((o as any)?.error || null),
    };
  });
  const aNow = legsNow[0];
  const bNow = legsNow.length > 1 ? legsNow[1] : null;
  const anyPlaced = legsNow.some((l) => l.ok);
  await svc.entities.AutoExecOrder.update(created.id, {
    status: anyPlaced ? 'sent' : 'failed',
    legs: legsNow,
    ...(aNow?.ok && aNow.ticket ? { leg_a_ticket: String(aNow.ticket) } : {}),
    ...(bNow?.ok && bNow.ticket ? { leg_b_ticket: String(bNow.ticket) } : {}),
    broker_confirmed_at: anyPlaced ? confirmedAt : null,
    half_filled: Boolean(aNow?.ok) && Boolean(bNow) && !bNow.ok,
    entry_price: decision.price ?? null,
    quote_bid: quote.bid ?? null,
    quote_ask: quote.ask ?? null,
  }).catch(() => null);

  const aLeg = outcomes[0];
  const bLeg = outcomes.length > 1 ? outcomes[1] : null;
  const placed: any[] = outcomes.filter((o) => o.ok);
  let failure: string | null = null;
  if (!aLeg?.ok) failure = aLeg?.error || 'Order A was refused.';
  else if (bLeg && !bLeg.ok) failure = bLeg.error || 'Order B was refused.';

  if (!placed.length) {
    await svc.entities.AutoExecOrder.update(created.id, {
      status: 'failed',
      legs: legsNow,
      reason: failure || 'No order could be placed.',
      processed_at: new Date().toISOString(),
      entry_price: decision.price ?? null,
      quote_bid: quote.bid ?? null,
      quote_ask: quote.ask ?? null,
      breakeven_status: 'skipped',
      breakeven_note: 'Nothing was open, so there is nothing to move.',
    }).catch(() => {});
    await alertOwner(svc, {
      type: 'refused',
      eventId: `${created.id}:failed`,
      orderId: created.id,
      instrument: internal,
      title: `${internal} — order refused`,
      body: `${failure} Nothing is open on the account for this signal.`,
    });
    return { signal: signal.id, action: 'failed', reason: failure };
  }

  // ── Protect what filled, before anything else ────────────────────────────
  // One shared look for both tickets, then both stops and targets are checked
  // and set at the same time — never one leg, then the other.
  await resolveTickets(sessionId, signal.id, placed);
  const after = (await readPositions(sessionId)) || [];
  const halfFilled = Boolean(failure) && !bLeg?.ok;
  const deadline = Date.now() + TIMING.protectWindowMs;
  const notes: string[] = [];
  let urgent = false;
  let urgentTicket: string | null = null;
  let urgentNote = '';

  const protections = await Promise.all(
    placed.map(async (leg) => {
      // The answer may have named no ticket: the position is found by this
      // engine's own comment, and that ticket is what is protected from here on.
      const match = positionsWithPrefix(after, `${commentPrefixOf(signal.id)}${leg.leg === 'A' ? 'a' : 'b'}`)[0] || null;
      const ticket = leg.ticket
        ? String(leg.ticket)
        : (match ? String(match.ticket ?? match.position ?? match.id ?? '') : '');
      if (!leg.ticket && ticket) leg.ticket = ticket;
      if (!ticket) {
        return {
          leg,
          note: `Order ${leg.leg} filled, but the broker has not named its ticket yet — its stop and target were sent with the order and the sweep keeps checking it by its comment.`,
        };
      }
      const res = await protectPosition({
        sessionId,
        ticket,
        direction: String(signal.direction),
        sl: Number.isFinite(stopLoss) ? stopLoss : null,
        tp: leg.tp,
        label: `Order ${leg.leg}`,
        deadlineMs: deadline,
        positions: after,
      });
      return { leg, res };
    }),
  );

  for (const out of protections) {
    const { leg, res } = out;
    if (!res) {
      if (out.note) notes.push(out.note);
      continue;
    }
    leg.protected = res.ok;
    leg.note = res.note;
    if (res.closed) leg.closed = true;
    if (res.urgent) {
      urgent = true;
      urgentTicket = String(leg.ticket);
      urgentNote = res.note;
    }
    if (res.note) notes.push(res.note);
  }

  // The real fill of each leg, read from the broker once. Order B's own entry is
  // the price its break-even stop must land on, so it is recorded from the
  // position itself — never from the signal, never from the order's request.
  const filled = (await readPositions(sessionId)) || after;
  for (const leg of placed) {
    const pos = positionOf(filled, leg.ticket);
    const entry = pos ? Number(pos.open_price ?? pos.price_open) : NaN;
    if (Number.isFinite(entry)) leg.entry = entry;
  }

  const bEntry = placed.find((l) => l.leg === 'B')?.entry;
  const aEntry = placed.find((l) => l.leg === 'A')?.entry;

  const reason = [
    halfFilled
      ? `Order A is open on its own — ${failure}`
      : legs.length > 1 ? 'Two orders sent.' : 'One order sent, aimed at TP1.',
    ...notes,
  ].join(' ');

  await svc.entities.AutoExecOrder.update(created.id, {
    status: 'sent',
    legs: placed,
    leg_a_ticket: placed.find((l) => l.leg === 'A')?.ticket ? String(placed.find((l) => l.leg === 'A').ticket) : null,
    leg_b_ticket: bLeg?.ok ? String(bLeg.ticket) : null,
    leg_b_entry: bEntry != null ? String(bEntry) : null,
    half_filled: halfFilled,
    b_attempts: halfFilled ? 1 : 0,
    entry_price: aEntry != null ? aEntry : (decision.price ?? null),
    quote_bid: quote.bid ?? null,
    quote_ask: quote.ask ?? null,
    reason,
    breakeven_status: bLeg?.ok ? 'waiting' : 'skipped',
    breakeven_note: bLeg?.ok
      ? 'Waiting for Order A to reach TP1.'
      : halfFilled ? 'Order B is not open, so there is nothing to move.' : 'One order only (aimed at TP1), so there is no Order B to move.',
    urgent_unprotected: urgent,
    urgent_ticket: urgentTicket,
    urgent_note: urgentNote || null,
    urgent_alert_at: urgent ? new Date().toISOString() : null,
    processed_at: new Date().toISOString(),
    // The engine's own clock for this signal, kept for the record only: how long
    // each step took, so the seconds can be read back instead of estimated.
    ...(ctx.timings
      ? { timings: { ...ctx.timings, confirmed_at: new Date().toISOString() } }
      : {}),
  }).catch(() => {});

  ctx.sent += 1;
  ctx.openCount += placed.length;

  // ONE alert per pair: the trade, and — when Order B was refused — the fact
  // that only one leg is open, in the same message.
  const details = [
    `${placed.length} × ${LOT_SIZE} lots at market`,
    aEntry != null ? `entry ${aEntry}` : null,
    Number.isFinite(stopLoss) ? `stop ${stopLoss}` : null,
    legs[0]?.tp != null ? `TP1 ${legs[0].tp}` : null,
    legs[1]?.tp != null ? `TP2 ${legs[1].tp}` : null,
  ].filter(Boolean).join(' · ');

  await alertOwner(svc, {
    type: halfFilled ? 'half_filled' : 'opened',
    eventId: `${created.id}:opened`,
    orderId: created.id,
    instrument: internal,
    title: halfFilled
      ? `${internal} — only one leg is open`
      : `${internal} ${String(signal.direction).toUpperCase()} opened`,
    body: halfFilled
      ? `${details}. Order A stays managed; Order B did not fill: ${failure} It is retried up to ${TIMING.bRetryMax} times while the zone rules still pass.`
      : details,
  });
  if (urgent) {
    await alertOwner(svc, {
      type: 'unprotected',
      eventId: `${created.id}:urgent:${urgentBucket()}`,
      orderId: created.id,
      instrument: internal,
      urgent: true,
      title: `URGENT — ${internal} is unprotected`,
      body: `${urgentNote} The engine keeps retrying on every pass.`,
    });
  }

  return { signal: signal.id, action: 'sent', half_filled: halfFilled, urgent, notes };
}

// ── A half-filled pair: Order B tried again ─────────────────────────────────
// Only after a REFUSAL (a rejection), only while the signal is still live and
// its zone rules still pass, and at most TIMING.bRetryMax times.
export async function retryLegB(order: any, ctx: PassCtx) {
  if (order.half_filled !== true) return null;
  if (Number(order.b_attempts || 0) >= TIMING.bRetryMax) return null;
  const { svc, sessionId, dry } = ctx;
  if (dry) return null;

  const signal = await svc.entities.Signal.get(String(order.signal_id)).catch(() => null);
  if (!signal || String(signal.status) !== 'active') {
    await svc.entities.AutoExecOrder.update(order.id, {
      half_filled: false,
      reason: `${String(order.reason || '')} Order B is not retried: the signal is no longer live.`.trim(),
    }).catch(() => {});
    return { order: order.id, action: 'b_stopped' };
  }

  const brokerSymbol = String(order.broker_symbol || '');
  const quote: any = await quoteNow(ctx, brokerSymbol);
  if (!quote) return { order: order.id, action: 'b_no_price' };

  const resolution = await resolveBrokerSymbol(svc, String(order.pair || '').toUpperCase(), { given: brokerSymbol });
  const decision = decideEntry(signal, quote, {
    maxAgeMinutes: Number(ctx.setting?.max_signal_age_minutes) || DEFAULT_MAX_SIGNAL_AGE_MIN,
    maxSpreadPct: Number(ctx.setting?.max_spread_pct) || DEFAULT_MAX_SPREAD_PCT,
    marketClosed: isMarketClosedAt(String(order.pair || '').toUpperCase(), ctx.nowMs, resolution.klass),
    nowMs: ctx.nowMs,
  });
  if (decision.action !== 'enter') return { order: order.id, action: 'b_waiting', reason: decision.reason };

  const attempt = Number(order.b_attempts || 0) + 1;
  const leg = { leg: 'B', tp: Number(order.tp2), volume: LOT_SIZE };
  const placed = await placeLeg(sessionId, signal, leg, brokerSymbol, Number(order.stop_loss), attempt);

  if (!placed.ok) {
    await svc.entities.AutoExecOrder.update(order.id, {
      b_attempts: attempt,
      half_filled: attempt < TIMING.bRetryMax,
      reason: `${String(order.reason || '')} Order B retry ${attempt} of ${TIMING.bRetryMax} did not fill: ${placed.error}`.trim(),
    }).catch(() => {});
    if (attempt >= TIMING.bRetryMax) {
      await alertOwner(svc, {
        type: 'half_filled',
        eventId: `${order.id}:half-final`,
        orderId: order.id,
        instrument: order.pair,
        title: `${order.pair} stays on one leg`,
        body: `Order B was refused ${attempt} times. Order A stays open and managed; there is no break-even for it.`,
      });
    }
    return { order: order.id, action: 'b_failed' };
  }

  const after = (await readPositions(sessionId)) || [];
  const res = await protectPosition({
    sessionId,
    ticket: String(placed.ticket),
    direction: String(order.direction),
    sl: Number(order.stop_loss),
    tp: Number(order.tp2),
    label: 'Order B',
    deadlineMs: Date.now() + TIMING.protectWindowMs,
    positions: after,
  });
  const pos = positionOf(after, placed.ticket);
  const entry = pos ? Number(pos.open_price ?? pos.price_open) : NaN;
  const kept = Array.isArray(order.legs) ? order.legs.filter((l: any) => l.leg !== 'B') : [];

  await svc.entities.AutoExecOrder.update(order.id, {
    leg_b_ticket: String(placed.ticket),
    leg_b_entry: Number.isFinite(entry) ? String(entry) : order.leg_b_entry ?? null,
    half_filled: false,
    b_attempts: attempt,
    legs: [...kept, { ...leg, ticket: placed.ticket, ok: true, attempt }],
    breakeven_status: 'waiting',
    breakeven_note: 'Order B filled later — break-even applies as normal.',
    urgent_unprotected: res.urgent ? true : Boolean(order.urgent_unprotected),
    urgent_ticket: res.urgent ? String(placed.ticket) : order.urgent_ticket ?? null,
    urgent_note: res.urgent ? res.note : order.urgent_note ?? null,
    reason: `Order B filled on retry ${attempt}. Both legs are open.`,
  }).catch(() => {});

  await alertOwner(svc, {
    type: 'half_filled_filled',
    eventId: `${order.id}:half-filled:${attempt}`,
    orderId: order.id,
    instrument: order.pair,
    title: `${order.pair} — Order B filled`,
    body: `Both legs are open now, on retry ${attempt}. Break-even applies as normal.`,
  });
  if (res.urgent) {
    await alertOwner(svc, {
      type: 'unprotected',
      eventId: `${order.id}:urgent:${urgentBucket()}`,
      orderId: order.id,
      instrument: order.pair,
      urgent: true,
      title: `URGENT — ${order.pair} is unprotected`,
      body: `${res.note} The engine keeps retrying.`,
    });
  }
  return { order: order.id, action: 'b_filled' };
}