// ── Auto execution: the pass and its cadence ────────────────────────────────
//
// One pass, in this order:
//   0. URGENT      a position that could not be protected and could not be
//                  closed is retried on every pass until it is gone.
//   1. SWEEP       every open position carrying this engine's own comment must
//                  hold that signal's stop — fixed, or closed.
//   2. BREAK-EVEN  Order A closed at TP1 → Order B's stop to B's own entry.
//   3. ENTRIES     one row per live signal: entered, or waiting with the reason.
//
// There is NO "worth taking" filter. The only reasons to skip are the safety
// rules, and every one is written to the log and told to the owner.
//
//   off  — returns immediately; no session, no read, no write, no order, no
//          loop. One entity read is the whole cost of an OFF pass.
//   dry  — the session is opened READ-ONLY: the plan is logged, nothing is
//          sent, moved or closed.
//   live — real orders, with every safety limit applied before each entry.
//
// This file is ONE pass and nothing else. The cadence lives in watch.ts: while a
// signal waits for its zone the engine holds a live price stream and runs this
// same pass the moment the fill-side price enters the zone. A pass may also be
// handed the stream's own quote (opts.quotes), so the entry acts on exactly the
// price that triggered it.

import {
  MAX_SIGNALS_PER_RUN,
  DEFAULT_MAX_SIGNAL_AGE_MIN,
  DEFAULT_MAX_SPREAD_PCT,
  GUARD_TTL_MS,
} from './config.ts';
import { readWarmQuotes, readWarmAccount, saveWarmAccount, resolveSymbolFast } from './warm.ts';
import { readSetting, noteCheck, readLedger, acquireLock, releaseLock, channelLabel } from './store.ts';
import { planLegs, enterSignal, retryLegB, keysFor, noteFinal } from './orders.ts';
import { settleDeadWaiting } from './settle.ts';
import { handleUrgent, sweepOwnPositions, manageBreakEven, noteClosed, recoverPending } from './care.ts';
import { accountGuard, ensureAutoExecSession, readSnapshot, readPositions } from './broker.ts';
import { resolveCredentials } from './account.ts';
import { alertOwner } from './alerts.ts';
import { evaluateLimits, dayKeyOf } from './limits.ts';
import { decideEntry } from './decide.ts';
import { resolveBrokerSymbol } from '../fxrelayer/symbolResolve.ts';
import { dailyStopCheck, readHalt } from './dailyStop.ts';
import { flushPendingCloses } from './channelClose.ts';
import { kickGuard } from './kick.ts';

export { readSetting, ensureSetting, healSettings } from './store.ts';
export { planLegs } from './orders.ts';

const pageOf = (page: any): any[] => (Array.isArray(page) ? page : page?.items || []);

// ── Simulated run — the owner only, never a real order ───────────────────────
async function simulateRun(svc: any, setting: any, sim: any) {
  if (sim?.guard_login) {
    const guard = await accountGuard(svc, String(sim.guard_login));
    return { ok: true, simulated: true, guard };
  }
  const signal = sim?.signal;
  if (!signal || !signal.id) return { ok: false, simulated: true, error: 'A signal with an id is required.' };
  const internal = String(signal.pair || '').toUpperCase();
  const brokerSymbol = sim?.broker_symbol
    ? String(sim.broker_symbol)
    : (await resolveBrokerSymbol(svc, internal, { given: signal.broker_symbol || null })).brokerSymbol || null;
  const decision = decideEntry(signal, sim?.quote ?? null, {
    maxAgeMinutes: Number(setting?.max_signal_age_minutes) || DEFAULT_MAX_SIGNAL_AGE_MIN,
    maxSpreadPct: Number(setting?.max_spread_pct) || DEFAULT_MAX_SPREAD_PCT,
    marketClosed: Boolean(sim?.market_closed),
    nowMs: Date.now(),
  });
  const limits = evaluateLimits({
    setting,
    account: sim?.account ?? null,
    openPositions: Number(sim?.open_positions) || 0,
  });
  const legs = decision.action === 'enter' && limits.ok ? planLegs(signal) : [];
  return { ok: true, simulated: true, state: 'dry', internal, broker_symbol: brokerSymbol, decision, limits, legs };
}

// ── One pass ─────────────────────────────────────────────────────────────────
export async function runAutoExec(base44: any, opts: any = {}) {
  const svc = base44.asServiceRole;
  const setting = await readSetting(svc);

  if (opts?.simulate) return simulateRun(svc, setting, opts.simulate);

  const state = String(setting?.state || 'off');
  if (state === 'off') {
    return { ok: true, state, ran: false, reason: 'The switch is off — nothing was read or sent.' };
  }
  if (!setting?.id) {
    // No pass can run at all, so no signal can be taken. Said out loud, once an
    // hour, instead of being a silent 500 in a log nobody reads.
    await alertOwner(svc, {
      type: 'no_setting_row',
      eventId: new Date().toISOString().slice(0, 13),
      title: 'Auto execution — the setting row is missing',
      body: 'The single setting row could not be read, so no pass can run and no signal can be taken. Open the Auto execution panel, which recreates the row.',
    }).catch(() => null);
    return { ok: false, state, ran: false, reason: 'no_setting_row' };
  }
  const isDry = state === 'dry';

  // A trigger is never dropped because another pass happens to be finishing: a
  // signal that lands while a pass holds the lock waits for it here, inside its
  // own invocation, for up to two seconds. Dropping the trigger is how a signal
  // used to sit unread until the next five-minute timer.
  // A signal's own trigger waits for the lock far longer than a stream tick:
  // a pass settling several signals can hold it for seconds, and standing down
  // after two seconds left the brand-new signal with no row at all — so the watch
  // could not even see it and it sat until the next timer. A tick has another one
  // arriving in a moment, so it does not need to wait.
  // A NEW signal's own trigger is the only one that waits: its whole job is to
  // serve a signal that has just landed. Every other trigger returns the moment
  // the lock is taken and says it needs a pass straight after — standing here two
  // seconds only to answer "another pass is running" spent part of a signal's life
  // doing nothing, and the next tick was already late when it began.
  const signalOwnTrigger = String(opts?.trigger || '') === 'signal';
  const lockWaits = signalOwnTrigger ? 40 : 0;
  const lockStartMs = Date.now();
  let token = await acquireLock(svc, setting);
  for (let i = 0; i < lockWaits && !token; i += 1) {
    await new Promise((r) => setTimeout(r, 250));
    const fresh = await readSetting(svc);
    token = await acquireLock(svc, fresh || setting);
  }
  if (!token) {
    return { ok: true, state, ran: false, needs_pass_after: true, reason: 'Another pass is already running.' };
  }

  try {
    const nowMs = Date.now();
    // A pass started by a NEW signal is the one that decides a real trade in the
    // first moment it exists: it takes the shortest route to that decision and
    // leaves every housekeeping step until after the orders are out.
    const trigger = String(opts?.trigger || '');
    // A NEW signal, and a price tick on the stream, are the two moments that have
    // to become an order within a second or two. Both take the shortest route to
    // the decision and leave every housekeeping step until after the orders are
    // out. The scheduled pass and the sixty-second sweep run everything first,
    // exactly as they always have.
    const fastPath = trigger === 'signal' || trigger === 'stream';
    // A stream tick judges the one signal whose price it saw, so it names that
    // signal. Every other trigger — the entity trigger on save, the scheduled
    // window, the sixty-second sweep — takes the WHOLE open set in one pass: a
    // burst of signals saved together is then settled by whichever pass wins the
    // lock, instead of the losers standing down and leaving their signals for the
    // next timer.
    const onlyId = opts?.signal_id && (trigger === 'stream' || fastPath) ? String(opts.signal_id) : null;

    // The signal and its own ledger rows are read AT THE SAME TIME. On the fast
    // path those two reads are the only thing standing between the signal landing
    // and the entry decision, so they are never taken one after the other.
    let signals: any[] = [];
    let ledger: any = null;
    if (onlyId) {
      const [one, held] = await Promise.all([
        svc.entities.Signal.get(onlyId).catch(() => null),
        readLedger(svc, [onlyId], { lean: fastPath }),
      ]);
      if (one) signals = [one];
      signals = signals.filter((s) => String(s.status) === 'active' && s.archived !== true);
      // Only that signal's own rows are of any use if the signal is the one that
      // will be decided; otherwise the whole open set is read below.
      if (signals.length) ledger = held;
    }
    if (!signals.length) {
      const page = await svc.entities.Signal.filter(
        { status: 'active', archived: { $ne: true } },
        // Wide enough that a busy desk can never push an undecided signal out of
        // the window: a signal outside the read was never looked at at all, which
        // is the one way a signal could sit with no outcome and no reason.
        { sort: '-created_date', limit: 60 },
      );
      signals = pageOf(page);
    }

    // Limit-order signals are never taken by auto execution: they are set by the
    // members' own swipes as real pending limits. They are left out before any
    // decision, so they leave no outcome rows behind either.
    signals = signals.filter((s) => String(s?.order_type || '') !== 'Limit');
    // A partner's signals are for her own clients; the owner's engine never copies them.
    signals = signals.filter((s) => !(Array.isArray(s?.viewer_ids) && s.viewer_ids.length > 0));

    // A pass started by one new signal needs that signal's own rows and the
    // trades still being watched — not the day's whole ledger. A pass with NO
    // signal to decide is pure housekeeping, so it reads the wide ledger and
    // therefore sees a claim a dead pass left behind.
    if (!ledger) {
      const ids = signals.map((s) => String(s.id));
      // The sweep is now every twenty seconds, so it must stay cheap: it reads
      // this pass's own signals and the trades still being watched, not the
      // whole day's ledger. The 24-hour scan only ever fed the fingerprint
      // record, and a fingerprint never stands a signal down — so nothing about
      // a decision changes, only how much the sweep costs per cycle.
      ledger = await readLedger(svc, ids, { lean: (fastPath || trigger === 'catchup') && ids.length > 0 });
    }

    // A waiting row whose signal the desk has since finished (a target, a stop,
    // cancelled, expired, archived, deleted) is closed here with its one final
    // outcome. Nothing still live is touched, so no entry decision changes — a
    // signal can simply never end with no outcome, and a dead row can never keep
    // the price stream subscribed to its instrument for ever.
    // Housekeeping that can wait: a signal pass reaches its decision first and
    // lets the watch window settle dead rows a moment later.
    const settledWaiting = fastPath
      ? []
      : await settleDeadWaiting(svc, trigger === 'catchup' ? { readAll: true } : { rows: ledger.rows });

    const pendingBreakEven = ledger.sent.some(
      (r) => r.leg_b_ticket && !['done', 'skipped', 'failed'].includes(String(r.breakeven_status || '')),
    );
    const urgent = ledger.sent.some((r) => r.urgent_unprotected === true);
    // A `sent` row whose tickets have not all gone is still WATCHED: its stop is
    // swept and its break-even managed on every pass until both legs close. A
    // `pending` row is watched too — it may be a pass that died holding a claim.
    const watched = ledger.rows.filter(
      (r) => (r.status === 'pending') || (r.status === 'sent' && !r.closed_at && (r.leg_a_ticket || r.leg_b_ticket)),
    );
    const open = signals.filter((s) => !ledger.finalFor(s.id));
    // Signals with no outcome of ANY kind yet: the only ones that can be missed.
    const unseen = open.filter((s) => !ledger.waitingFor(s.id));
    // The sweep's own promise: if it cannot reach the account, a live signal is
    // never left to sit silently. One alert per signal, deduped by its own key —
    // so a relay outage tells the owner by instrument instead of saying nothing.
    const unreachable = async (why: string) => {
      if (String(opts?.trigger || '') !== 'catchup') return;
      for (const s of unseen) {
        const pair = String(s.pair || '').toUpperCase();
        await alertOwner(svc, {
          type: 'unprocessed',
          eventId: `${s.id}:unprocessed`,
          instrument: pair,
          title: `${pair} — the engine could not process this signal`,
          body: `${why} The signal is still live, nothing was placed for it, and the sweep retries it every 60 seconds.`,
        });
      }
    };

    // The only gate: is there anything to do at all?
    if (!pendingBreakEven && !urgent && !watched.length && !open.length) {
      await noteCheck(svc, setting, 'Checked — nothing waiting.');
      return {
        ok: true,
        state,
        ran: false,
        waiting: 0,
        settled_waiting: settledWaiting,
        reason: 'Nothing to do — no session was opened.',
      };
    }

    // ── The account's state, without asking what is already known ────────────
    // The details check, the isolation check, the session and the snapshot are the
    // same work on every pass. On the fast path the answers the background loop
    // has just produced are used while they are fresh — so a signal that lands
    // inside its zone is decided at once — and anything stale is read for real,
    // exactly as before. None of this can let an unguarded account trade: the
    // verdict is only trusted inside its own five-minute window, and the figures
    // only while they are younger than ACCOUNT_WARM_MS.
    const warm = fastPath ? await readWarmAccount(svc) : null;
    const warmGuardOk =
      Boolean(warm?.guard_ok) && Date.now() - (Number(warm?.guard_at) || 0) < GUARD_TTL_MS;

    let credentials: any = { ok: true, login: warm?.guard_login || null };
    if (!warmGuardOk) {
      credentials = await resolveCredentials(svc);
      if (!credentials.ok) {
        await noteCheck(svc, setting, 'Account details missing — nothing can trade.', 'The dedicated account details have not been provided yet.', true);
        await unreachable('The dedicated account details are not on file.');
        return { ok: false, state, ran: false, reason: 'details_missing' };
      }
    }

    let guard: { ok: boolean; error: string | null } = { ok: true, error: null };
    if (!warmGuardOk) {
      // The isolation check (this login must not also be a member's account) is a
      // fact about the ACCOUNT, not about this pass. Its answer is recorded and
      // trusted for five minutes, so a brand-new signal never waits on five member
      // lists (about 1,200 rows) before it can be looked at.
      const guardAge = Date.now() - (Date.parse(String(setting?.guard_at || '')) || 0);
      const guardFresh = setting?.guard_ok === true && guardAge < GUARD_TTL_MS;
      guard = fastPath && guardFresh ? { ok: true, error: null } : await accountGuard(svc, credentials.login);
      if (!guardFresh && setting?.id) {
        await svc.entities.AutoExecSetting
          .update(setting.id, { guard_ok: guard.ok, guard_at: new Date().toISOString() })
          .catch(() => {});
      }
      // Kept where the NEXT pass — a different invocation, with no memory shared
      // with this one — will find it.
      await saveWarmAccount(svc, {
        guard_ok: guard.ok,
        guard_at: Date.now(),
        guard_login: String(credentials.login || ''),
      }).catch(() => null);
    }
    if (!guard.ok) {
      await noteCheck(svc, setting, guard.error, guard.error, true);
      await unreachable(guard.error || 'The account refused the details on file.');
      return { ok: false, state, ran: false, reason: 'account_refused', error: guard.error };
    }

    // On the fast path the stored session is used at once and the snapshot read
    // doubles as its proof of life: probing the session first was a whole extra
    // broker round trip in front of every new signal. An expired session is still
    // reopened below, in this same pass, exactly as before.
    let sessionId = '';
    let snapshot: any = { ok: false, account: null, positions: [], error: null };
    if (fastPath && setting?.session_id) {
      sessionId = String(setting.session_id);
      // The loop has just read this same account on this same session: those
      // figures stand, and the broker is not asked again before the decision.
      snapshot = warm
        ? {
            ok: true,
            warm: true,
            account: {
              balance: warm.balance,
              equity: warm.equity,
              margin: warm.margin,
              free_margin: warm.free_margin,
            },
            positions: [],
            error: null,
          }
        : await readSnapshot(sessionId);
    } else {
      const session = await ensureAutoExecSession(base44, svc, setting);
      if (!session.ok) {
        await noteCheck(svc, setting, session.error || 'No session.', session.error || null, true);
        await unreachable(session.error || 'The dedicated session could not be opened.');
        return { ok: false, state, ran: false, reason: 'session_unavailable' };
      }
      sessionId = String(session.sessionId);
      snapshot = await readSnapshot(sessionId);
    }
    // An expired session is reopened once, in the same pass, so a signal that
    // arrives at that moment is still taken instead of waiting for the next one.
    // The session the fast path trusted has gone (expired, refused, unauthorised).
    // The engine re-opens its OWN session through the existing path and reads
    // again, so a pass never ends with a live signal unserved because the session
    // was shut under it.
    const sessionSaid = /expired|session|unauthor|forbidden|401|403/i.test(String(snapshot.error || ''));
    if (!snapshot.ok && sessionSaid && (open.length || watched.length || pendingBreakEven || urgent)) {
      await noteCheck(svc, setting, 'The engine re-opened its own session before reading the account.', snapshot.error || null, true);
      const reopened = await ensureAutoExecSession(base44, svc, { ...setting, session_id: null });
      if (reopened.ok && reopened.sessionId) {
        sessionId = String(reopened.sessionId);
        snapshot = await readSnapshot(sessionId);
      }
    }
    if (!snapshot.ok) {
      await noteCheck(svc, setting, 'The account could not be read.', snapshot.error, true);
      await unreachable(snapshot.error || 'The account could not be read.');
      return { ok: false, state, ran: false, reason: 'account_unreadable', error: snapshot.error };
    }

    // What the limits are judged against: the account's own open count when the
    // figures came from the loop, the positions actually read otherwise.
    const openCount = snapshot.warm ? Number(warm?.open_count) || 0 : snapshot.positions.length;
    // Figures that came from the broker are passed on to the next pass.
    if (!snapshot.warm) {
      void saveWarmAccount(svc, {
        balance: snapshot.account?.balance ?? null,
        equity: snapshot.account?.equity ?? null,
        margin: snapshot.account?.margin ?? null,
        free_margin: snapshot.account?.free_margin ?? null,
        open_count: snapshot.positions.length,
      }).catch(() => null);
    }

    const today = dayKeyOf(nowMs);
    let activeSetting = setting;
    if (String(setting?.day_key || '') !== today) {
      const patch = { day_key: today, day_start_balance: snapshot.account?.balance ?? null };
      await svc.entities.AutoExecSetting.update(setting.id, patch).catch(() => {});
      activeSetting = { ...setting, ...patch };
    }

    // ── The daily -5% stop ──────────────────────────────────────────────────
    // Judged on exactly the figures the limits are judged on — the day's own
    // opening balance against equity now — and run on EVERY pass, whatever its
    // trigger, so it is never true only while a watch window happens to be open.
    // While it is on, every entry below is refused and marked decided.
    const daily = await dailyStopCheck({
      svc,
      setting: activeSetting,
      sessionId,
      account: snapshot.account,
      positions: snapshot.positions,
      dry: isDry,
      nowMs,
    });
    // A channel reply that asked for a close while the entry was still in flight
    // is finished here, in a pass that already holds the lock and the positions.
    if (watched.length) {
      await flushPendingCloses({ svc, sessionId, rows: ledger.rows, dry: isDry }).catch(() => null);
    }
    const halt = await readHalt(svc, nowMs);

    const ctx: any = {
      svc,
      setting: activeSetting,
      // The halt as it stands for the Irish day in force: the gate every entry
      // path reads.
      halt,
      daily,
      sessionId,
      account: snapshot.account,
      positions: snapshot.positions,
      // Seeded with the stream's own quote when the stream triggered this pass.
      quotes: new Map<string, any>(Object.entries(opts?.quotes || {})),
      dry: isDry,
      ledger,
      nowMs,
      openCount,
      // True when the figures this pass judged on came from the loop rather than
      // a broker read — the positions are then read after the orders, not before.
      warmOnly: Boolean(snapshot.warm),
      sent: 0,
      // The engine's own clock for this signal, written on the row at the end so
      // the seconds between the signal landing and the orders going out can be
      // read back instead of guessed at. Nothing decides on it.
      timings: {
        trigger,
        pass_start: new Date(nowMs).toISOString(),
        lock_wait_ms: Math.max(0, nowMs - lockStartMs),
        price_from_warm: Boolean(snapshot.warm),
      },
    };

    // The housekeeping this engine also does — an unprotected position, the stop
    // sweep, a released claim, break-even, Order B retries — is real work, but it
    // is never a reason for a NEW signal to wait. On the fast path it runs after
    // the entry has been decided and sent; on every other pass it runs first,
    // exactly as it always has.
    let careOut: any = { urgentOut: null, sweep: null, recovered: [], breakeven: null, bRetries: [] };
    const care = async () => {
      // A fast pass decided on the loop's figures, so the positions are read HERE
      // — after the orders are out, never before the decision.
      const positions = ctx.warmOnly ? ((await readPositions(sessionId)) || []) : snapshot.positions;
      const urgentOut = await handleUrgent({ svc, sessionId, positions, orders: ledger.watching, dry: isDry });
      const sweep = await sweepOwnPositions({ svc, sessionId, positions, orders: ledger.watching, dry: isDry });
      // A claim row whose pass died before it could record a fill is resolved by
      // what the broker actually holds — never left blocking the signal for ever.
      const recovered = await recoverPending({ svc, orders: ledger.watching, positions, nowMs });
      // A released claim frees its signal right now, in this same pass, instead
      // of costing the trade another full cycle.
      if (recovered.some((r: any) => r.action === 'released')) {
        // Mutated in place: the pass context already holds this same object.
        Object.assign(ledger, await readLedger(svc, signals.map((s) => String(s.id))));
      }
      const breakeven = await manageBreakEven({
        svc,
        setting: activeSetting,
        sessionId,
        positions,
        quotes: ctx.quotes,
        dry: isDry,
        // A settled pair — both tickets gone — can never need a break-even, and
        // asking the broker about it on every pass is what made a pass slow.
        // The rows themselves are kept for the record; only the work is skipped.
        orders: ledger.sent.filter((r: any) => !r.closed_at),
      });

      // A row whose tickets are both gone is finished: it stops being watched.
      await noteClosed(svc, ledger.sent, positions);

      const bRetries: any[] = [];
      for (const row of ledger.sent.filter((r: any) => !r.closed_at)) {
        if (ctx.sent >= MAX_SIGNALS_PER_RUN) break;
        const res = await retryLegB(row, ctx);
        if (res) bRetries.push(res);
      }
      return { urgentOut, sweep, recovered, breakeven, bRetries };
    };
    if (!fastPath) careOut = await care();

    // The price the live stream last saw, when it is fresh enough to act on: a
    // brand-new signal decides on that instead of paying for a broker read.
    if (fastPath && open.length) {
      const warm = await readWarmQuotes(svc);
      for (const s of open) {
        const sym = String(s.broker_symbol || '');
        const q = sym ? warm[sym] : null;
        if (q) {
          ctx.quotes.set(sym, { bid: q.bid, ask: q.ask, warm: true, age_ms: Date.now() - q.ts });
        }
      }
      ctx.timings.price_at = new Date().toISOString();
      ctx.timings.warm_symbols = Object.keys(warm).length;
    }

    // A claim a dead pass left behind blocks its own signal, and the housekeeping
    // that resolves it now runs AFTER the entries — which would leave that signal
    // untaken for a whole cycle. So a pending claim on a signal that is about to
    // be judged is resolved first, here: if the broker holds the order the row is
    // finished, and if it holds nothing the claim is released and the signal is
    // taken in this same pass.
    if (fastPath && open.some((s) => ledger.watching.some((r: any) => String(r.status) === 'pending' && String(r.signal_id) === String(s.id)))) {
      const positions = snapshot.warm ? (await readPositions(sessionId)) || [] : snapshot.positions;
      const early = await recoverPending({ svc, orders: ledger.watching, positions, nowMs });
      if (early.some((r: any) => r.action === 'released')) {
        Object.assign(ledger, await readLedger(svc, signals.map((s) => String(s.id)), { lean: true }));
      }
    }

    const results: any[] = [];
    // Every open signal is looked at; the cap counts what this pass SENDS. It
    // must not slice the list — the first few signals are usually the ones
    // already taken, so slicing starved every signal after them for ever.
    for (const signal of open) {
      if (ctx.sent >= MAX_SIGNALS_PER_RUN) break;
      const internal = String(signal.pair || '').toUpperCase();
      // The broker's name for this instrument: the one the loop already resolved
      // when it has it, so the pass does not read the symbol list to place an
      // order it has already placed the same instrument for.
      const resolution = await resolveSymbolFast(svc, internal, signal.broker_symbol || null);
      if (!resolution.ok) {
        const reason = `Symbol not mapped: ${resolution.reason || 'the broker does not offer this instrument'}`;
        const channel = await channelLabel(svc, signal.channel);
        const row = await skipsUnmapped(svc, signal, internal, reason, ledger, isDry);
        await alertOwner(svc, {
          type: 'symbol_not_mapped',
          eventId: `${signal.id}:outcome`,
          orderId: row?.id,
          instrument: internal,
          title: `${internal} — symbol not mapped`,
          body: channel ? `${reason} · channel ${channel}` : reason,
        });
        results.push({ signal: signal.id, action: 'skipped', reason });
        continue;
      }
      results.push(await enterSignal(signal, internal, resolution, ctx));
    }

    // The entry is out, so the housekeeping follows it — same work, same rules,
    // a moment later.
    if (fastPath) careOut = await care();

    const waiting = results.filter((r) => r.action === 'waiting').length;
    const summary = isDry
      ? `Dry run — ${ctx.sent} plan(s), ${waiting} waiting.`
      : `${ctx.sent} signal(s) traded${waiting ? `, ${waiting} waiting` : ''}.`;
    await noteCheck(svc, activeSetting, summary, null, true);

    // ── The guard starts NOW ────────────────────────────────────────────────
    // A pair has just been opened, which is exactly when the -5% stop matters —
    // and the next scheduled guard run could be five minutes away. It is started
    // through the guard's own entry point and never awaited: the guard holds a
    // window of its own, so waiting here would hold this pass open for minutes.
    // A failure is swallowed — this can never touch the pass that just traded, and
    // the five-minute run picks the pair up regardless.
    if (!isDry && ctx.sent > 0) kickGuard(base44, 'first_order');

    return {
      ok: true,
      state,
      ran: true,
      waiting,
      sent: ctx.sent,
      results,
      settled_waiting: settledWaiting,
      urgent: careOut.urgentOut,
      sweep: careOut.sweep,
      recovered: careOut.recovered,
      breakeven: careOut.breakeven,
      b_retries: careOut.bRetries,
    };
  } finally {
    await releaseLock(svc, setting, token);
  }
}

// A signal whose instrument the broker does not offer: one final row, one alert.
async function skipsUnmapped(svc: any, signal: any, internal: string, reason: string, ledger: any, dry: boolean) {
  return noteFinal(
    svc, signal, keysFor(signal, dry), internal, null, 'skipped', reason, {}, ledger.waitingFor(signal.id),
  );
}

// The cadence — the live stream, and its pass — lives in watch.ts, so this file
// stays one pass with no timer in it.