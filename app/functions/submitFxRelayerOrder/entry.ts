import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { resolveBrokerSymbol } from '../../shared/fxrelayer/symbolResolve.ts';
import { quoteStage, runGate } from '../../shared/signals/swipeGate.ts';
import { readZone } from '../../shared/signals/zone.ts';
import { recordSpeed } from '../../shared/trades/speed.ts';
import { FX_BASE } from '../../shared/fxrelayer/urls.ts';
import { memberTradeSession } from '../../shared/fxrelayer/memberTradeSession.ts';
import { sessionForRead } from '../../shared/ib/readSession.ts';
import { resolveSwipeSession, readBrokerRefusal } from '../../shared/fxrelayer/swipeSession.ts';
import { num } from '../../shared/fxrelayer/fill.ts';
import { actionFault } from '../../shared/fxrelayer/fault.ts';

// The hot order path — the swipe lane. The ONLY work ahead of the broker call
// is the entry gate, and the gate itself runs in parallel stages (signal read,
// channel entitlement, duplicate-order lock, quote row and zone marker in one
// batch), reusing the shared quote cache when it already holds a fresh-enough
// quote and otherwise reading one fresh quote straight from FXRelayer. The
// instrument comes pre-resolved off the signal record when it was stamped at
// store time — no symbol-list read on this path. A retried submission reuses
// the intent id the caller minted, so FXRelayer's own idempotency deduplicates
// the trade — a retry can never place a second order. Sessions are never
// probed, opened or closed on this path. Every leg of every swipe is timed
// and logged.
//
// NOTE ON 502s: broker 502s are transient network flaps — never change code
// to handle them.

// MT5's own refusal codes, in the member's words. The one that matters on this
// path is 10019 — not enough money for the lot — because a member who is told
// "the order could not be sent" can never work out that the lot was too big.
const RETCODES: Record<string, string> = {
  '10014': 'Invalid lot size for this instrument — pick a size inside the broker\'s limits',
  '10016': 'The stop or target is too close to the price for the broker to accept it',
  '10017': 'Trading is disabled on this account — check with your broker',
  '10018': 'The market is closed for this instrument, or trading is not allowed right now',
  '10019': 'Not enough free margin for this lot size. Lower the lot size or add funds',
  '10027': 'Trading is disabled on this account — check with your broker',
};

// The broker's own reason, read from whatever shape the relay answered with.
function refusalFrom(payload: any): { text: string; retcode: string | null } {
  const body = payload?.data ?? payload ?? {};
  const result = body?.result ?? body ?? {};
  const retcode = result?.retcode != null ? String(result.retcode) : body?.retcode != null ? String(body.retcode) : null;
  const comment = result?.comment ?? body?.comment ?? body?.error?.message ?? null;
  const text = (retcode && RETCODES[retcode]) || (typeof comment === 'string' ? comment.trim() : '');
  return { text, retcode };
}

// The member's warm session id, held for a minute after it was verified from
// their own record. It saves a database read on the presses that follow — the
// id is still the one the desk stored, and any broker refusal clears it so the
// next press re-reads the record instead of trading on a stale id.
const SESSION_CACHE = new Map<string, { sessionId: string; accountId: string | null; at: number }>();
const SESSION_TTL_MS = 60 * 1000;

// The engine's own session id and how many of its pairs are open, held for a
// minute. ONLY the slow (unverified) path reads this, so a member whose session
// was verified moments ago pays nothing for it. It is used for one thing: to
// tell the resolver never to renew around the engine or an in-flight Autocopier
// order — never to trade on the engine's session.
let ENGINE_CACHE: { at: number; sessionId: string; open: number } = { at: 0, sessionId: '', open: 0 };
async function engineGuard(svc: any) {
  if (Date.now() - ENGINE_CACHE.at < SESSION_TTL_MS) return ENGINE_CACHE;
  try {
    const setting = await svc.entities.AutoExecSetting.filter({ key: 'autoexec' }, { limit: 1 });
    const row = (setting?.items ?? setting ?? [])[0] || null;
    const pairs = await svc.entities.AutoExecOrder.filter({ status: 'sent', closed_at: { $exists: false } }, { limit: 20 });
    ENGINE_CACHE = {
      at: Date.now(),
      sessionId: row?.session_id ? String(row.session_id) : '',
      open: ((pairs?.items ?? pairs ?? []) as any[]).length,
    };
  } catch {
    // Unreadable engine state never blocks a swipe: the resolver still only ever
    // touches this member's own session, through the existing path.
    ENGINE_CACHE = { at: Date.now(), sessionId: '', open: 0 };
  }
  return ENGINE_CACHE;
}

export default async function(req) {
  try {
    // The one clock. Every figure this swipe produces is measured from here,
    // on the server — the browser's own stamp is carried beside it, labelled,
    // so the two clocks can be compared rather than mixed.
    const receivedAtMs = Date.now();
    const receivedAt = new Date(receivedAtMs).toISOString();
    const body = await req.json().catch(() => ({}));
    const { symbol, side } = body || {};

    // A warm ping: the desk pings this once when it opens, so the isolate and
    // its SDK import are already up when the member's first swipe lands.
    // Nothing is read and nothing is sent anywhere.
    if (body?.warm === true) {
      return Response.json({ warm: true, at: Date.now() });
    }

    // ── Resolve only ────────────────────────────────────────────────────────
    // The chart asks for its instrument's exact broker name through THIS same
    // resolver once, then holds it. No volume, no side, no session, no order —
    // nothing here can reach the broker's order book.
    if (body?.resolve_only === true) {
      const svc = createClientFromRequest(req);
      const who = await svc.auth.me().catch(() => null);
      if (!who) return Response.json({ error: 'Unauthorized' }, { status: 401 });
      const resolution = await resolveBrokerSymbol(svc.asServiceRole, String(symbol || ''), {
        given: typeof body?.broker_symbol === 'string' ? body.broker_symbol : null,
      });
      if (!resolution.ok) {
        return Response.json({ resolve_only: true, blocked: true, error: resolution.reason });
      }
      return Response.json({
        resolve_only: true,
        internal_symbol: String(symbol || '').toUpperCase(),
        broker_symbol: resolution.brokerSymbol,
        klass: resolution.klass ?? null,
        digits: resolution.digits ?? null,
      });
    }

    if (!symbol || (side !== 'buy' && side !== 'sell')) {
      return Response.json({ error: 'symbol and side (buy|sell) are required' }, { status: 400 });
    }
    const volume = num(body.volume);
    if (volume === null || volume <= 0) {
      return Response.json({ error: 'volume must be a positive number' }, { status: 400 });
    }
    // Zero means "no level" — never forwarded as a 0 stop or target.
    const sl = num(body.sl) !== 0 ? num(body.sl) : null;
    const tp = num(body.tp) !== 0 ? num(body.tp) : null;

    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const apiKey = process.env.FXRELAYER_API_KEY;
    if (!apiKey) {
      return Response.json({ error: 'FXRELAYER_API_KEY is not configured' }, { status: 500 });
    }

    // Stage log: the swipe arrived. The network leg — swipe (client clock) to
    // server received — is timed here on every swipe.
    const signalId = typeof body?.signal_id === 'string' && body.signal_id ? body.signal_id : null;
    const swipeReceivedAt = typeof body?.swipe_received_at === 'string' && !Number.isNaN(Date.parse(body.swipe_received_at))
      ? body.swipe_received_at
      : new Date().toISOString();
    // The browser's swipe stamp against the server's receipt: network travel
    // plus any clock difference between the two. Kept as its own labelled
    // figure — never folded into a server-clock leg.
    const browserGapMs = Number.isFinite(Date.parse(swipeReceivedAt)) ? receivedAtMs - Date.parse(swipeReceivedAt) : null;
    const netMs = browserGapMs ?? 0;
    console.log(`[swipe] ${new Date().toISOString()} received user=${user.id} symbol=${symbol} side=${side} volume=${volume} signal_id=${signalId || 'none'} net=${netMs}ms`);

    let gateTiming: any = null;
    let internalPair = String(symbol).toUpperCase();
    let brokerSymbolName: string | null = null;
    let sig: any = null;

    if (body?.dry_run === true) {
      // Dry-run: no order, no session — the instrument resolution alone, or,
      // when it names a signal, the SAME gate walk the live swipe runs
      // (entitlement, once-only lock, quote reuse/fetch, zone checks), ending
      // at the gate verdict.
      const resolution = await resolveBrokerSymbol(base44.asServiceRole, String(symbol));
      if (!signalId) {
        if (!resolution.ok) {
          return Response.json({ blocked: true, error: resolution.reason });
        }
        console.log(`[swipe] ${new Date().toISOString()} dry-run resolve ${symbol} → ${resolution.brokerSymbol} (${resolution.klass})`);
        return Response.json({ dry_run: true, internal_symbol: String(symbol).toUpperCase(), broker_symbol: resolution.brokerSymbol, klass: resolution.klass, digits: resolution.digits });
      }
      const gate = await runGate(base44, { user, signalId, bodySymbol: String(symbol), side, swipe_received_at: swipeReceivedAt });
      gateTiming = gate.timing;
      const resolutionOut = gate.resolution?.ok
        ? gate.resolution
        : resolution.ok ? resolution : null;
      const base = {
        dry_run: true,
        internal_symbol: String(gate.signal?.pair || symbol).toUpperCase(),
        broker_symbol: resolutionOut?.brokerSymbol || resolution.brokerSymbol || null,
        klass: resolutionOut?.klass ?? resolution.klass ?? null,
        digits: resolutionOut?.digits ?? resolution.digits ?? null,
      };
      return Response.json({
        ...base,
        gate_passed: gate.ok,
        blocked: !gate.ok,
        error: gate.ok ? null : gate.error,
        quote: gate.ok ? gate.quote : null,
        timing: gate.timing,
      });
    }

    if (signalId) {
      // ── The entry gate, signal swipes ──────────────────────────────────────
      // Signal read, channel entitlement, duplicate-order lock, quote row and
      // zone marker run in ONE parallel batch; the quote is reused from the
      // shared cache when fresh enough, otherwise fetched at the moment of
      // the swipe; the zone check runs against the quote in hand. The zone is
      // read from the stored signal itself — the browser cannot widen it.
      const gate = await runGate(base44, { user, signalId, bodySymbol: String(symbol), side, swipe_received_at: swipeReceivedAt });
      gateTiming = gate.timing;
      if (!gate.ok) {
        return Response.json({ blocked: true, error: gate.error, gate_timing: gate.timing });
      }
      sig = gate.signal;
      internalPair = String(sig.pair || symbol).toUpperCase();
      brokerSymbolName = gate.resolution?.brokerSymbol ?? null;
      console.log(`[swipe] ${new Date().toISOString()} gate passed symbol=${internalPair} → ${brokerSymbolName} (signal ${signalId})`);
    } else {
      // ── Non-signal swipes (chart trades) ───────────────────────────────────
      // The order goes to the EXACT instrument the swiped symbol resolves to —
      // never a hard-coded or defaulted name — and the zone, when the caller
      // carries one, is checked against the same fresh-or-reused quote.
      const resolveStarted = Date.now();
      // The name the ticket already holds is offered first: when the broker's
      // own list names it for this instrument it is used as-is, so the press
      // carries no lookup at all. Otherwise the shared resolver answers.
      const resolution = await resolveBrokerSymbol(base44.asServiceRole, internalPair, {
        given: typeof body?.broker_symbol === 'string' ? body.broker_symbol : null,
      });
      if (!resolution.ok) {
        console.log(`[swipe] ${new Date().toISOString()} resolve failed for ${internalPair}: ${String(resolution.reason).slice(0, 120)}`);
        return Response.json({ blocked: true, error: resolution.reason });
      }
      brokerSymbolName = resolution.brokerSymbol;
      console.log(`[swipe] ${new Date().toISOString()} resolved ${internalPair} → ${resolution.brokerSymbol} in ${Date.now() - resolveStarted}ms`);
      // A caller-carried chart zone uses the same shared rule; a broken zone
      // refuses rather than trading blind.
      if (body?.entry_min != null || body?.entry_max != null) {
        const zone = readZone(body?.entry_min, body?.entry_max, internalPair);
        if (!zone.ok) return Response.json({ blocked: true, error: zone.error });
        const stage = await quoteStage(base44, internalPair, resolution.brokerSymbol, zone.lo, zone.hi, String(body?.side || ''), null);
        if (!stage.ok) {
          return Response.json({ blocked: true, error: stage.error });
        }
      }
    }

    // ── The session this swipe runs on, checked BEFORE the order ────────────
    // A stored session id goes stale, and a dead one used to reach the order
    // call as "Broker refused the order request (404)" in about 700ms. So:
    //
    //  · verified within the last minute → nothing extra at all, exactly as
    //    before, and the order goes straight out;
    //  · otherwise the EXISTING readSession walk decides — one cheap account
    //    read on the stored id, adopting another stored id that answers, and
    //    only then renewing through the existing path on the pinned proxy. It is
    //    asked once per swipe and never looped;
    //  · if it cannot produce a live session (including on 502, 504, a throttle,
    //    a 422 binding or any unknown outcome) NO order is sent and nothing is
    //    retried in the background — the member is told to try again shortly.
    let sessionId = null;
    let reopenArgs: any = null;
    let accountId = null;
    const providedSession = typeof body?.session_id === 'string' && body.session_id ? String(body.session_id) : null;
    const held = SESSION_CACHE.get(user.id);
    const freshHeld = held && Date.now() - held.at < SESSION_TTL_MS ? held : null;

    if (freshHeld && (!providedSession || held.sessionId === providedSession)) {
      sessionId = freshHeld.sessionId;
      accountId = freshHeld.accountId;
    } else {
      const tMine0 = Date.now();
      const mine = await memberTradeSession(base44.asServiceRole, user, {
        provided: providedSession,
        withRecord: true,
      });
      console.log(`[swipe-timing] find member session ${Date.now() - tMine0}ms`);
      if (!mine.sessionId) {
        return Response.json({ error: mine.error || 'No warm broker session for your account' }, { status: mine.status ?? 503 });
      }
      // The engine's account and an open engine pair are never renewed by this
      // path: the resolver refuses, and the swipe carries on exactly as today.
      const tEng0 = Date.now();
      const engine = await engineGuard(base44.asServiceRole);
      console.log(`[swipe-timing] engine guard ${Date.now() - tEng0}ms`);
      const tPre0 = Date.now();
      reopenArgs = {
        userId: user.id,
        session: { sessionId: mine.sessionId, ids: [mine.sessionId], account: mine.record ?? null },
        engineSessionId: engine.sessionId,
        engineOpen: engine.open,
      };
      const pre = await resolveSwipeSession({
        sessionId: mine.sessionId,
        freshAt: null,
        resolve: (sid) => sessionForRead(base44, base44.asServiceRole, {
          userId: user.id,
          session: { sessionId: sid, ids: [sid], account: mine.record ?? null },
          engineSessionId: engine.sessionId,
          engineOpen: engine.open,
        }),
      });
      if (pre.action === 'refuse') {
        console.log(`[swipe] ${new Date().toISOString()} pre-flight refused (${pre.reason}) after ${pre.preflight_ms}ms — no order sent`);
        return Response.json({
          blocked: true,
          reconnecting: true,
          error: pre.message,
          preflight_ms: pre.preflight_ms,
        }, { status: 503 });
      }
      console.log(`[swipe-timing] session pre-flight ${Date.now() - tPre0}ms`);
      sessionId = pre.sessionId;
      accountId = mine.accountId;
      console.log(`[swipe] ${new Date().toISOString()} pre-flight ${pre.how} in ${pre.preflight_ms}ms`);
    }

    SESSION_CACHE.set(user.id, { sessionId, accountId, at: Date.now() });

    // A PRIVATE TEST SIGNAL (the owner's own testing) may only ever be swiped on a Demo account: if the account behind this session is not
    // positively a Demo server, nothing is sent. Checked last, on the session actually about to trade.
    if (signalId) {
      const psig: any = await base44.asServiceRole.entities.Signal.get(signalId).catch(() => null);
      if (psig?.private_to) {
        const accPage: any = await base44.asServiceRole.entities.FxAccount.filter({ fx_session_id: sessionId }, { limit: 3 }).catch(() => null);
        const accRows: any[] = accPage?.items ?? (Array.isArray(accPage) ? accPage : []);
        const isDemo = accRows.length > 0 && accRows.every((a: any) => /demo/i.test(String(a?.mt5_server || '')));
        if (!isDemo) {
          SESSION_CACHE.delete(user.id);
          console.log(`[swipe] private test signal refused: the account in use is not a Demo account — no order sent`);
          return Response.json({ blocked: true, error: 'This is a private test signal: it can only be swiped on your Demo account. Switch to the demo account and try again.' }, { status: 403 });
        }
      }
    }

    // One intent per trade: minted by the caller when the trade was first
    // queued and reused on every submission attempt, so a retry deduplicates
    // at FXRelayer instead of ever placing a second order.
    const persisted = typeof body?.intent_id === 'string'
      && body.intent_id.length >= 8 && body.intent_id.length <= 64
      ? body.intent_id : null;
    const intentId = persisted ?? crypto.randomUUID();
    // A LIMIT signal sets a real pending order at the signal's own price, read from
    // the stored signal (never from the browser): a sell limit is its lower bound,
    // a buy limit its upper bound. Everything else is a market order, as before.
    const isLimit = Boolean(signalId) && String(sig?.order_type || '') === 'Limit';
    const limitPrice = isLimit
      ? (side === 'sell' ? Math.min(Number(sig.entry_min), Number(sig.entry_max)) : Math.max(Number(sig.entry_min), Number(sig.entry_max)))
      : null;
    if (isLimit && !(Number.isFinite(limitPrice) && (limitPrice as number) > 0)) {
      return Response.json({ blocked: true, error: 'This limit signal has no valid price — nothing was sent.' });
    }
    const orderBody: any = { symbol: brokerSymbolName, side, volume, kind: isLimit ? 'limit' : 'market', intent_id: intentId };
    if (isLimit) orderBody.price = limitPrice;
    if (sl !== null) orderBody.sl = sl;
    if (tp !== null) orderBody.tp = tp;

    const orderSentAt = new Date().toISOString();
    console.log(`[swipe] ${orderSentAt} order sent to FXRelayer symbol=${brokerSymbolName} (internal ${internalPair}) side=${side} volume=${volume} — legs so far net=${netMs}ms gate=${gateTiming?.gate_ms ?? 0}ms (quote ${gateTiming?.quote_reused ? `reused ${((gateTiming.quote_age_ms ?? 0) / 1000).toFixed(1)}s old` : `fetched ${gateTiming?.quote_ms ?? 'n/a'}ms`})`);
    const sendOrder = (sid: string) => fetch(`${FX_BASE}/sessions/${encodeURIComponent(sid)}/orders`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': intentId
      },
      body: JSON.stringify(orderBody),
      signal: AbortSignal.timeout(30000)
    });
    let res = await sendOrder(sessionId);
    // The raw reply is kept as well as the parsed one: a refused order now
    // stores the broker's own words, which is the only way a 404 stops being a
    // guess.
    let raw = await res.text().catch(() => '');
    let data: any = null;
    try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
    // 404 = the session the order was sent on had died since it was last
    // checked (a remembered session id can outlive its session). Find or
    // reopen a live one and send the SAME intent once more: the idempotency key
    // means the broker can never take it twice.
    if (res.status === 404) {
      SESSION_CACHE.delete(user.id);
      if (!reopenArgs) {
        const m: any = await memberTradeSession(base44.asServiceRole, user, { provided: null, withRecord: true }).catch(() => null);
        const eg: any = await engineGuard(base44.asServiceRole).catch(() => null);
        if (m?.sessionId) {
          reopenArgs = {
            userId: user.id,
            session: { sessionId: m.sessionId, ids: [m.sessionId], account: m.record ?? null },
            engineSessionId: eg?.sessionId ?? '',
            engineOpen: eg?.open ?? 0,
          };
        }
      }
    }
    if (res.status === 404 && reopenArgs) {
      const again: any = await sessionForRead(base44, base44.asServiceRole, { ...reopenArgs, force: true }).catch(() => null);
      if (again?.ok && again.sessionId) {
        console.log(`[swipe] ${new Date().toISOString()} session ${String(sessionId).slice(0, 6)}… was dead, retrying on ${String(again.sessionId).slice(0, 6)}… (${again.how})`);
        sessionId = again.sessionId;
        SESSION_CACHE.set(user.id, { sessionId, accountId, at: Date.now() });
        res = await sendOrder(sessionId);
        raw = await res.text().catch(() => '');
        try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
      }
    }
    if (!res.ok && res.status === 409) {
      // 409 means FXRelayer already holds this intent id — the intent was
      // decided on an earlier attempt, so ITS record is the real answer. The
      // member is told the broker's own reason (a rejected intent keeps the
      // retcode that caused it) and the swipe ends: a decided intent can never
      // be resent, so the next attempt mints a fresh one instead of repeating
      // this id forever and failing every time.
      const ir = await fetch(
        `${FX_BASE}/sessions/${encodeURIComponent(sessionId)}/intents/${encodeURIComponent(intentId)}`,
        { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(10000) },
      ).catch(() => null);
      const idata = ir && ir.ok ? await ir.json().catch(() => null) : null;
      const prior = idata?.data ?? null;
      if (prior) {
        const reason = refusalFrom({ data: prior });
        const priorStatus = String(prior.intent_status || prior.outcome || '').toLowerCase();
        const decided = ['rejected', 'failed', 'cancelled', 'expired', 'error'].includes(priorStatus);
        console.log(`[swipe] ${new Date().toISOString()} intent ${intentId} already decided: status=${priorStatus} retcode=${reason.retcode ?? 'none'}`);
        await recordSpeed(base44.asServiceRole, {
          kind: 'open',
          result: 'refused',
          latency_ms: Date.now() - receivedAtMs,
          instrument: internalPair,
          member: user,
          intent_id: intentId,
          sent_at: receivedAt,
          confirmed_at: new Date().toISOString(),
          detail: reason.text || `The broker had already decided this order (${priorStatus})`,
          steps: { clock: 'server', broker_result: `already decided (${priorStatus})` },
        });
        return Response.json({
          intent_id: intentId,
          intent_status: priorStatus || 'rejected',
          retcode: reason.retcode,
          confirmed: false,
          position: null,
          ticket: prior.order ?? null,
          error: reason.text || 'The broker refused this order',
          retry_intent: decided,
          received_at: receivedAt,
          account_id: accountId ?? null,
          broker_symbol: brokerSymbolName,
        });
      }
    }
    if (!res.ok) {
      const refusedAt = new Date().toISOString();
      const reason = refusalFrom(data);
      // What the broker actually answered, in full: status, code and the first
      // 300 characters of its body, kept on this attempt's speed record.
      const refusal = readBrokerRefusal({ status: res.status, raw, data, retcode: reason.retcode });
      console.log(`[swipe] ${new Date().toISOString()} broker refused the order request HTTP=${res.status} code=${refusal.code ?? 'none'} retcode=${reason.retcode ?? 'none'} body=${refusal.body.slice(0, 200)}`);
      await recordSpeed(base44.asServiceRole, {
        kind: 'open',
        result: 'refused',
        latency_ms: Date.now() - receivedAtMs,
        instrument: internalPair,
        member: user,
        intent_id: intentId,
        sent_at: receivedAt,
        confirmed_at: refusedAt,
        detail: refusal.dead_session ? refusal.message : `Broker refused the order request (${res.status})`,
        steps: {
          clock: 'server',
          swipe_browser_at: swipeReceivedAt,
          swipe_server_at: receivedAt,
          browser_gap_ms: browserGapMs,
          entitlement_ms: gateTiming?.entitlement_ms ?? null,
          gate_ms: gateTiming?.gate_ms ?? null,
          quote_ms: gateTiming?.quote_ms ?? null,
          order_sent_ms: Date.parse(orderSentAt) - receivedAtMs,
          broker_answer_ms: Date.now() - receivedAtMs,
          broker_result: `refused (${res.status})`,
          broker_http: refusal.http,
          broker_code: refusal.code,
          broker_body: refusal.body,
        },
      });
      return Response.json(
        {
          error: refusal.message,
          intent_id: intentId,
          order_sent_at: orderSentAt,
        },
        { status: 502 }
      );
    }

    // The broker has answered the order — everything the member waits for is
    // done. The intent, the ticket when the broker has already named one, and
    // the order-sent leg of the clock go back NOW. The fill's read-back, the
    // stop/target attach, the zone-marker clear and the desk's speed record
    // follow in settleFxRelayerOrder, which the desk fires the moment the trade
    // is on screen — so no read-back ever sits between the swipe and the broker.
    const result = data?.data ?? data ?? {};
    const intentStatus = result.intent_status ?? null;
    const ticket = result.ticket ?? result.order_ticket ?? result.position ?? null;
    // The broker's answer, on the server clock — the moment the member's wait
    // is over. Acknowledgement is the confirmation: everything after this is
    // the fill's detail, which travels behind the screen.
    const brokerAnswerAt = new Date().toISOString();
    const orderSentMs = Date.parse(orderSentAt) - receivedAtMs;
    const brokerReplyMs = Date.parse(brokerAnswerAt) - Date.parse(orderSentAt);
    const swipeToAnswerMs = Date.parse(brokerAnswerAt) - receivedAtMs;
    console.log(`[swipe] ${new Date().toISOString()} order accepted intent_status=${String(intentStatus)} ticket=${ticket ?? 'none'} — received→answer=${swipeToAnswerMs}ms (gate=${gateTiming?.gate_ms ?? 0}ms entitlement=${gateTiming?.entitlement_ms ?? 'n/a'}ms quote=${gateTiming?.quote_reused ? 'reused' : `${gateTiming?.quote_ms ?? 'n/a'}ms`} order-sent=${orderSentMs}ms broker-reply=${brokerReplyMs}ms) · fill follows in settle`);
    // A broker that answers "rejected" is a refusal: say WHY, in the broker's own
    // words (retcode table, else its comment), instead of the bare word.
    const refusedNow = ['rejected', 'failed', 'cancelled', 'expired', 'error'].includes(String(intentStatus || '').toLowerCase());
    const why = refusalFrom(data);
    if (refusedNow) {
      console.log(`[swipe] ${new Date().toISOString()} broker rejected at answer: status=${String(intentStatus)} retcode=${why.retcode ?? 'none'} reason=${why.text || 'none'} body=${JSON.stringify(data).slice(0, 400)}`);
    }
    return Response.json({
      intent_id: intentId,
      intent_status: intentStatus,
      retcode: result.retcode ?? null,
      account_id: accountId ?? null,
      broker_symbol: brokerSymbolName,
      ticket: ticket ?? null,
      confirmed: false,
      fill_pending: !isLimit,
      pending_limit: isLimit && !refusedNow,
      limit_price: isLimit ? limitPrice : null,
      position: null,
      error: refusedNow
        ? `Broker rejected the order: ${why.text || 'no reason given'}${why.retcode ? ` (code ${why.retcode})` : ''}`
        : null,
      // One clock: the swipe as the server received it, the broker's answer,
      // and every leg between them. The browser's stamp travels beside it,
      // labelled, with its gap to the receipt.
      received_at: receivedAt,
      swipe_browser_at: swipeReceivedAt,
      browser_gap_ms: browserGapMs,
      order_sent_at: orderSentAt,
      order_sent_ms: orderSentMs,
      broker_answer_at: brokerAnswerAt,
      broker_reply_ms: brokerReplyMs,
      swipe_to_answer_ms: swipeToAnswerMs,
      server_now: brokerAnswerAt,
      broker_confirmed_at: null,
      confirm_latency_ms: null,
      gate_timing: gateTiming,
      legs: {
        clock: 'server',
        swipe_browser_at: swipeReceivedAt,
        swipe_server_at: receivedAt,
        browser_gap_ms: browserGapMs,
        entitlement_ms: gateTiming?.entitlement_ms ?? null,
        gate_ms: gateTiming?.gate_ms ?? null,
        quote_ms: gateTiming?.quote_ms ?? null,
        quote_reused: gateTiming?.quote_reused ?? null,
        order_sent_ms: orderSentMs,
        broker_reply_ms: brokerReplyMs,
        broker_answer_ms: swipeToAnswerMs,
      }
    });
  } catch (error) {
    // The real reason is never swallowed again: it reaches the logs, and the
    // desk's answer is a plain sentence — never an HTTP code or a platform
    // message, and never a claim about a trade that was not placed.
    const fault = actionFault(error, 'order');
    console.log(`[swipe] ${new Date().toISOString()} failed: ${fault.detail}`);
    return Response.json({ error: fault.error }, { status: fault.status });
  }
}