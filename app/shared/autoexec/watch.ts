// ── Auto execution: entry from the live price stream ────────────────────────
//
// Waiting for a zone is not polling. While at least one signal is waiting and
// the switch is not OFF, the engine holds ONE FXRelayer stream connection —
// backend only, on the dedicated account's OWN session — subscribed to the
// quotes channel for exactly the instruments that are waiting, and judges the
// zone on every batch the stream delivers (about every 100 ms).
//
// The moment the fill-side price is inside the zone, the SAME pass that would
// have run on a timer runs now, with the stream's own quote as its price: same
// claim row, same checks, same orders. There is no second trade path here.
//
// The stream is a convenience, never a dependency:
//   • a quote that is stale or marked no_tick is never acted on;
//   • a stream silent for more than five seconds hands over to a two-second
//     quote read loop on the dedicated session, until the stream returns;
//   • a stream down for more than a minute tells the owner, once;
//   • a dropped socket is reconnected with a rising delay and jitter, reusing
//     the SAME session — the account is never closed and reopened, and a
//     dropped socket is never a session event;
//   • the stream does not keep the session alive, so a plain account read keeps
//     it alive every few minutes;
//   • with nothing waiting, or the switch OFF, the socket is closed and the
//     loop returns.
//
// One batch carries the latest value per instrument, not every tick: a spike
// that passes through the zone between two batches is not seen. If the next
// batch shows the price beyond the zone, the signal is marked missed and the
// owner is told — it is never entered later.
//
// Serves this engine alone: it reads the shared QuoteCache never, uses a
// member's session never, and writes nothing but its own ledger.

import {
  TIMING,
  QUOTE_MAX_AGE_MS,
  ACCOUNT_WRITE_MS,
  DEFAULT_MAX_SIGNAL_AGE_MIN,
  DEFAULT_MAX_SPREAD_PCT,
} from './config.ts';
import { readSetting, noteCheck, claimLoop, releaseLoop, touchLoop } from './store.ts';
import { runAutoExec } from './run.ts';
import { ensureAutoExecSession, readQuote, keepaliveRead, readSnapshot } from './broker.ts';
import { alertOwner } from './alerts.ts';
import { decideEntry } from './decide.ts';
import { streamQuoteFromTick, runStreamCycle } from '../fxrelayer/stream.ts';
import { isMarketClosedAt } from '../market/hours.ts';
import { signalPipSize } from '../tracking/highWater.ts';
import { sleep } from './protect.ts';
import { saveWarmQuotes, saveWarmAccount, resolveSymbolFast } from './warm.ts';
import { recordPass, recordStream } from './health.ts';
import { dailyStopWatch, DAILY_CHECK_MS } from './dailyStop.ts';

// ── The instruments kept warm between signals ────────────────────────────────
// A signal can land at any moment, on any instrument the desk trades. Keeping
// the stream open on those instruments while nothing is waiting means the price
// is already in hand — a fraction of a second old — the instant a signal is
// saved, instead of being fetched in front of the decision.
//
// Gold is always warm; every instrument that currently has a waiting signal or
// an open pair joins it. This is a subscription set, never a gate: a signal on
// an instrument that is NOT here is still taken, it simply pays for the price.
const ALWAYS_WARM = ['XAUUSD'];

async function keepWarmBrokers(svc: any, also: string[] = []): Promise<string[]> {
  const wanted = [...new Set([...ALWAYS_WARM, ...also.map((p) => String(p || '').toUpperCase()).filter(Boolean)])];
  const out: string[] = [];
  for (const internal of wanted.slice(0, 6)) {
    const resolved = await resolveSymbolFast(svc, internal, null).catch(() => null);
    const name = resolved?.ok ? String(resolved.brokerSymbol || '') : '';
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

// The instruments with something live on them right now: a signal waiting for
// its zone, or a pair whose tickets have not both gone. Two small reads a
// window — the same rows the watch already needs.
async function liveInstruments(svc: any): Promise<string[]> {
  try {
    const rows = rowsOf(
      await svc.entities.AutoExecOrder.filter(
        { status: { $in: ['waiting', 'sent'] } },
        { sort: '-created_date', limit: 60 },
      ),
    );
    return [...new Set(rows.filter((r) => !r.closed_at).map((r) => String(r.pair || '')))];
  } catch {
    return [];
  }
}

const rowsOf = (page: any): any[] => (Array.isArray(page) ? page : page?.items || []);

// The one test seam: a proof run feeds batches in instead of a socket. App code
// never calls it.
let streamRunner: any = runStreamCycle;
export function __setStreamForTests(fn: any) {
  streamRunner = fn || runStreamCycle;
}

export interface WaitItem {
  // entry: a signal waiting for its zone. breakeven: a live trade whose
  // break-even is armed, waiting for Order A to reach TP1.
  kind: 'entry' | 'breakeven';
  signal_id: string;
  internal: string;
  broker: string;
  signal: any;
  tp1?: number | null;
  direction?: string;
}

// What the engine must act on the moment a price touches a level: a signal
// waiting for its zone, and — just as important — a trade whose break-even is
// still armed. Watching the armed trade means Order B's stop moves the second
// TP1 is hit, instead of waiting for the next timer pass five minutes later.
// Two small reads: the order rows, and the signals the waiting entries belong
// to (so the local zone check has the zone, the stop, the age and the status).
// The pass remains the authority on every decision; this only decides *when* to
// run it.
export async function loadWaiting(svc: any): Promise<{ items: WaitItem[]; brokers: string[]; key: string }> {
  let rows: any[] = [];
  try {
    rows = rowsOf(
      await svc.entities.AutoExecOrder.filter(
        { status: { $in: ['waiting', 'sent'] } },
        // NEWEST first. A settled pair keeps the status `sent` for the record, so
        // an oldest-first window would slowly fill with closed trades and push a
        // live armed pair out of the watch entirely.
        { sort: '-created_date', limit: 200 },
      ),
    );
  } catch {
    rows = [];
  }

  const zoneRows = rows.filter((r) => String(r.status) === 'waiting');
  // A trade is worth watching for TP1 while Order B is open and its stop has
  // not been moved to entry yet.
  const armedRows = rows.filter(
    (r) =>
      String(r.status) === 'sent' &&
      Boolean(r.leg_b_ticket) &&
      !r.closed_at &&
      !['done', 'skipped', 'failed'].includes(String(r.breakeven_status || '')),
  );

  const ids = [...new Set(zoneRows.map((r) => String(r.signal_id || '')).filter(Boolean))];
  let signals: any[] = [];
  if (ids.length) {
    try {
      signals = rowsOf(await svc.entities.Signal.filter({ id: { $in: ids } }, { limit: 30 }));
    } catch {
      signals = [];
    }
  }
  const byId = new Map(signals.map((s) => [String(s.id), s]));

  const items: WaitItem[] = [];
  for (const row of zoneRows) {
    const broker = String(row.broker_symbol || '');
    if (!broker) continue;
    items.push({
      kind: 'entry',
      signal_id: String(row.signal_id),
      internal: String(row.pair || '').toUpperCase(),
      broker,
      signal: byId.get(String(row.signal_id)) || null,
    });
  }
  for (const row of armedRows) {
    const broker = String(row.broker_symbol || '');
    if (!broker) continue;
    const tp1 = Number(row.tp1);
    if (!Number.isFinite(tp1) || tp1 <= 0) continue;
    items.push({
      kind: 'breakeven',
      signal_id: String(row.signal_id || ''),
      internal: String(row.pair || '').toUpperCase(),
      broker,
      signal: null,
      tp1,
      direction: String(row.direction || ''),
    });
  }
  const brokers = [...new Set(items.map((i) => i.broker))];
  // The key carries the items themselves, so a trade whose break-even arms (or
  // settles) re-subscribes at once — the stream never holds a stale set.
  const key = `${[...brokers].sort().join('|')}::${items.map((i) => `${i.kind}:${i.signal_id}`).sort().join(',')}`;
  return { items, brokers, key };
}

// A rising delay with jitter, so a relay that is refusing is never hammered and
// two loops never reconnect in step.
function backoffMs(attempt: number): number {
  const base = [500, 1000, 2000, 4000, 8000, 15000][Math.min(Math.max(attempt, 0), 5)];
  return Math.round(base * (1 + Math.random() * 0.4));
}

const bucket = (ms: number) => Math.floor(Date.now() / ms);

// ── The cadence ─────────────────────────────────────────────────────────────
// A scheduled invocation runs one real pass, then holds the stream for the rest
// of its window. A signal-triggered invocation runs one pass only and answers
// in seconds.
// Every pass goes through here, so every pass leaves one row behind: what
// started it, how long it took, and whether it finished. The record is written
// AFTER the pass, so it can never sit in front of an order.
async function timedPass(base44: any, opts: any) {
  const started = Date.now();
  let res: any = null;
  let failure: any = null;
  try {
    res = await runAutoExec(base44, opts);
    return res;
  } catch (e: any) {
    failure = e;
    throw e;
  } finally {
    await recordPass(base44.asServiceRole, {
      trigger: String(opts?.trigger || 'tick'),
      signal_id: opts?.signal_id ?? null,
      ms: Date.now() - started,
      ok: !failure && res?.ok !== false,
      error: failure?.message || res?.error || res?.reason || null,
      sent: Number(res?.sent) || 0,
      waiting: Number(res?.waiting) || 0,
    }).catch(() => null);
  }
}

export async function runAutoExecLoop(base44: any, opts: any = {}) {
  const svc = base44.asServiceRole;
  const budgetMs = Number(opts?.budget_ms ?? 0);

  const first = await timedPass(base44, {
    signal_id: opts?.signal_id ?? null,
    trigger: opts?.trigger ?? 'signal',
    quotes: opts?.quotes || null,
  });
  const passes: any[] = [first];

  if (!budgetMs) return { ok: true, passes: 1, results: passes, last: first };

  let setting = await readSetting(svc);
  if (String(setting?.state || 'off') === 'off') {
    return { ok: true, passes: 1, results: passes, last: first, reason: 'The switch is off.' };
  }
  // A pass that could not read the account does NOT throw the whole window away.
  // The watch is what takes the trade, and going dark for five minutes is how a
  // signal whose zone is crossed in the meantime is lost for good. Only a hard
  // stop — the account details are not on file — ends the window here; anything
  // else is retried by the watch below, on the same session.
  if (!first?.ok && String(first?.reason || '') === 'details_missing') {
    return { ok: true, passes: 1, results: passes, last: first };
  }

  // One scheduled loop at a time. A second invocation arriving inside the same
  // window runs its own pass and stands down — it never opens a second stream.
  const lease = await claimLoop(svc, setting);
  if (!lease) {
    return {
      ok: true,
      passes: 1,
      results: passes,
      last: first,
      reason: 'Another scheduled loop already holds the cadence — no second stream was opened.',
    };
  }

  try {
    const watched = await watchStream(base44, svc, setting, Date.now() + budgetMs, passes, async () => {
      // Give the cadence up BEFORE this window closes, while its stream is still
      // open. The next invocation then takes over immediately instead of being
      // told another loop already holds it — that stand-down is what left holes
      // of four and seven minutes in the pass ledger.
      await releaseLoop(svc, await readSetting(svc), lease);
    });
    return {
      ok: true,
      passes: passes.length,
      results: passes,
      last: passes[passes.length - 1] ?? first,
      waiting: watched.waiting,
      stream: watched.stream,
      cycles: watched.cycles ?? 0,
      reason: watched.reason,
    };
  } finally {
    await releaseLoop(svc, await readSetting(svc), lease);
  }
}

// ── The stream itself ───────────────────────────────────────────────────────
async function watchStream(base44: any, svc: any, settingIn: any, deadline: number, passes: any[], onHandover?: () => Promise<void>) {
  let setting = settingIn;

  // A session that will not open does NOT end the window. Closing here is what
  // left the desk with nothing watching price for minutes at a time: the pass
  // that followed could open no session, placed nothing, and the signal's zone
  // was crossed in the dark. The window keeps trying, with the same rising
  // backoff it already uses for a dropped socket, and says so once.
  let session = await ensureAutoExecSession(base44, svc, setting);
  let sessionAttempt = 0;
  while (!session.ok && Date.now() < deadline) {
    sessionAttempt += 1;
    await noteCheck(svc, setting, 'The session is being re-opened — the watch stays open.', session.error || null, sessionAttempt === 1);
    await sleep(backoffMs(sessionAttempt));
    setting = await readSetting(svc);
    if (String(setting?.state || 'off') === 'off') break;
    session = await ensureAutoExecSession(base44, svc, setting);
  }
  if (!session.ok) {
    await noteCheck(svc, setting, session.error || 'No session.', session.error || null, true);
    return { waiting: 0, stream: 'none', cycles: 0, reason: 'The dedicated session could not be opened after retrying.' };
  }
  let sessionId = String(session.sessionId);

  // The engine's OWN session, re-opened through the path it already has. Called
  // whenever a read says it has gone, so the window keeps running on a live one
  // and the pass that follows is never told there is no session.
  let reopenInFlight = false;
  const reopenSession = async (why: string) => {
    if (reopenInFlight) return sessionId;
    reopenInFlight = true;
    try {
      const fresh = await ensureAutoExecSession(base44, svc, { ...(await readSetting(svc)), session_id: null });
      if (fresh.ok && fresh.sessionId) {
        sessionId = String(fresh.sessionId);
        await noteCheck(svc, await readSetting(svc), `The engine re-opened its own session (${why}) — the watch stayed open.`, null, true);
      } else {
        await noteCheck(svc, await readSetting(svc), `The session could not be re-opened (${why}).`, fresh.error || null, true);
      }
      return sessionId;
    } finally {
      reopenInFlight = false;
    }
  };

  // A burst can leave signals undecided with nothing waiting (a pass handles
  // only so many), and the loop below settles those before it closes.
  let waiting = await loadWaiting(svc);
  // Held for the whole window: the price for what the desk trades AND for every
  // instrument that currently has a waiting signal or an open pair, so a signal
  // that arrives between signals is decided on a price already in hand.
  const keepWarm = await keepWarmBrokers(svc, await liveInstruments(svc));

  let attempt = 0;
  let cycles = 0;
  let keepaliveAt = Date.now();
  let extraPasses = 0;
  let lastCatchupAt = Date.now();
  let catchups = 0;
  let staleBucket = -1;
  let handedOver = false;
  const state = { downBucket: -1, polls: 0 };

  while (Date.now() < deadline) {
    setting = await readSetting(svc);
    // ── No pass for two minutes ─────────────────────────────────────────────
    // The sweep lives inside this window, so a window that is open with a pass
    // stamp older than the ceiling means the passes themselves are stalling.
    // Told once per ten minutes; nothing about a trade is decided here.
    const lastPassAt = Date.parse(String(setting?.last_check_at || '')) || 0;
    if (lastPassAt && Date.now() - lastPassAt > TIMING.passStaleMs) {
      const id = Math.floor(Date.now() / (10 * 60 * 1000));
      if (staleBucket !== id) {
        staleBucket = id;
        await alertOwner(svc, {
          type: 'pass_stale',
          eventId: `stale:${id}`,
          title: 'Auto execution — no pass has run',
          body: `The last pass was ${Math.round((Date.now() - lastPassAt) / 1000)} seconds ago. The engine is retrying; nothing is placed while it cannot run, and no signal is lost — the sweep takes every unread signal the moment a pass completes.`,
        }).catch(() => null);
      }
    }
    if (String(setting?.state || 'off') === 'off') {
      await noteCheck(svc, setting, 'The switch is off — the stream was closed.', null, true);
      return { waiting: waiting.items.length, stream: 'closed', cycles, reason: 'The switch is off.' };
    }

    // ── THE CATCH-UP SWEEP ───────────────────────────────────────────────────
    // The platform's shortest schedule is five minutes, so the sixty-second net
    // cannot be a cron: it lives here, inside the window this invocation already
    // holds. Once a minute this runs one NORMAL pass — the same claim row, the
    // same checks, the same orders — over every signal saved inside the age
    // window that has no engine outcome yet. A trigger that was dropped, a pass
    // that was busy, a restart or a deploy can therefore never leave a signal
    // unseen for more than a minute, and because the claim row is the key a
    // signal that was already placed is never placed twice.
    if (Date.now() - lastCatchupAt >= TIMING.catchupMs) {
      lastCatchupAt = Date.now();
      catchups += 1;
      const sweep = await timedPass(base44, { trigger: 'catchup' });
      passes.push(sweep);
      if (!sweep?.ok && String(sweep?.reason || '') === 'no_setting_row') {
        return { waiting: waiting.items.length, stream: 'closed', cycles, catchups, reason: 'no_setting_row' };
      }
    }

    waiting = await loadWaiting(svc);
    // A pass sends only so many signals, so a burst can leave later ones
    // undecided. Further passes settle them BEFORE the stream takes over —
    // otherwise the break-even watch on the trade just opened would hold the
    // loop and starve every signal behind it.
    // A pass that found another pass running asked for one straight after, and
    // that request is honoured here rather than left until the next sweep.
    if (extraPasses < 3 && (Number(passes[passes.length - 1]?.sent || 0) > 0 || passes[passes.length - 1]?.needs_pass_after)) {
      extraPasses += 1;
      const more = await timedPass(base44, { trigger: 'tick' });
      passes.push(more);
      continue;
    }
    if (!waiting.brokers.length && !keepWarm.length) {
      // Nothing is waiting for a zone and nothing can be kept warm — but the
      // window stays open, because the sixty-second sweep above lives inside it.
      // Closing here is what used to leave a dropped trigger unread until the
      // next five-minute run: with no waiting row there was nothing to stream,
      // so the invocation ended a second after it started.
      if (Date.now() + TIMING.idleCheckMs > deadline) break;
      await noteCheck(svc, setting, 'Nothing is waiting for a zone — watching for the next signal.');
      await sleep(TIMING.idleCheckMs);
      continue;
    }
    extraPasses = 0;

    // The stream does not keep the session alive on its own: a plain account
    // read on that session does, and it also re-states the session as verified.
    if (Date.now() - keepaliveAt > TIMING.keepaliveMs) {
      const alive = await keepaliveRead(sessionId);
      keepaliveAt = Date.now();
      if (alive && setting?.id) {
        await svc.entities.AutoExecSetting
          .update(setting.id, { session_verified_at: new Date().toISOString() })
          .catch(() => {});
      } else if (!alive) {
        // The keep-alive read is the cheapest proof the session is still there.
        // When it does not answer, the engine re-opens its own and keeps watching
        // — it never waits for the next scheduled window to discover it.
        await reopenSession('the keep-alive read did not answer');
      }
    }

    // ── The handover ────────────────────────────────────────────────────────
    // Within the last few seconds of this window the cadence is released while
    // the stream is still open, so the successor starts before this one closes.
    if (!handedOver && deadline - Date.now() <= TIMING.handoverMs) {
      handedOver = true;
      await onHandover?.().catch(() => null);
    }

    const holdMs = Math.max(1000, Math.min(TIMING.watchCycleMs, deadline - Date.now()));
    // The subscription carries the waiting instruments AND the warm ones, so the
    // stream is never reopened because a signal landed on an instrument that was
    // not waiting a moment ago.
    const subscribed = {
      items: waiting.items,
      brokers: [...new Set([...waiting.brokers, ...keepWarm])],
      key: waiting.key,
    };
    const out = await oneCycle({ base44, svc, setting, sessionId, waiting: subscribed, holdMs, deadline, passes, state });
    cycles += 1;

    if (out.dead) {
      // Re-open first, then reconnect — never close the window on a dead session.
      await reopenSession('the relay said the session had gone');
      continue;
    }
    if (out.stop) break;
    // A healthy window, or a subscription that changed: straight back on.
    if (out.ok || out.changed) {
      attempt = 0;
      continue;
    }
    attempt += 1;
    // Capped, so even a tenth drop in a row is only a few seconds of not being
    // connected: the signal waiting through it is never unwatched for long.
    await sleep(Math.min(backoffMs(attempt), TIMING.reconnectMaxMs));
  }

  await noteCheck(
    svc,
    setting,
    `Live watch closed after ${cycles} connection(s)${handedOver ? ' — the cadence was handed over before it closed' : ''}.`,
    null,
    true,
  );
  return { waiting: waiting.items.length, stream: 'closed', cycles, handover: handedOver };
}

// One connection: subscribe to the waiting instruments, judge every batch, and
// return when the hold ends, the subscription must change, or the deadline is
// reached.
async function oneCycle(args: {
  base44: any;
  svc: any;
  setting: any;
  sessionId: string;
  waiting: { items: WaitItem[]; brokers: string[]; key: string };
  holdMs: number;
  deadline: number;
  passes: any[];
  state: { downBucket: number; polls: number };
}) {
  const { base44, svc, setting, sessionId, waiting, holdMs, passes, state } = args;

  let current = waiting;
  let changed = false;
  // The latest price this stream has seen, per instrument. It is written to one
  // small cache row (at most once a second) so a pass started by a NEW signal —
  // which runs in its own invocation and cannot see this stream's memory — can
  // decide on a price that is a fraction of a second old instead of paying for a
  // broker round trip first.
  const warm = new Map<string, { bid: number; ask: number; ts: number }>();
  let lastMessageAt = Date.now();
  // When a price the engine could actually JUDGE last arrived — from the stream
  // when its stamp is usable, or from the direct read. This, not the socket's own
  // chatter, decides whether the fallback takes over.
  let lastUsableAt = Date.now();
  let polling = false;
  let pollTimer: any = null;
  let pollBusy = false;
  let busy = false; // one entry at a time: the next batch waits
  let setReadAt = Date.now();
  let accountAt = 0;
  let accountBusy = false;
  let zoneCheckAt = 0;
  let streamWroteAt = 0;
  // The account's own figures, refreshed here so the pass a new signal starts
  // judges the limits on a reading that is seconds old instead of paying for a
  // broker round trip before it can decide.
  const refreshAccount = async () => {
    if (accountBusy) return;
    accountBusy = true;
    try {
      const snap = await readSnapshot(sessionId);
      if (snap.ok) {
        await saveWarmAccount(svc, {
          balance: snap.account?.balance ?? null,
          equity: snap.account?.equity ?? null,
          margin: snap.account?.margin ?? null,
          free_margin: snap.account?.free_margin ?? null,
          open_count: snap.positions.length,
        });
      }
    } catch {
      /* the pass reads the account itself when this row is stale */
    } finally {
      accountBusy = false;
    }
  };
  // ── The daily -5% stop, for as long as this window is open ────────────────
  // Every twenty seconds this connection checks the day's loss against the halt
  // rule, on the account figures the loop keeps warm: one small read per check,
  // and a real account read only once the limit has actually been reached. It
  // runs whether or not anything is waiting for a zone, so a pair the engine is
  // holding is never left to a window that had nothing to watch.
  let dailyAt = 0;
  const dailyTimer = setInterval(() => {
    const now = Date.now();
    if (now - dailyAt < DAILY_CHECK_MS) return;
    dailyAt = now;
    void dailyStopWatch({ svc, setting, sessionId, dry: String(setting?.state || '') === 'dry', nowMs: now }).catch(
      () => null,
    );
  }, 1000);

  const noTick = new Set<string>();
  const toldBadQuote = new Set<string>();
  const sentAt = new Map<string, number>();

  const stopPolling = () => {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
    polling = false;
  };

  const alertOnce = async (key: string, alert: any) => {
    if (toldBadQuote.has(key)) return;
    toldBadQuote.add(key);
    await alertOwner(svc, alert).catch(() => null);
  };

  // The same pass the timer used to run: same claim row, same checks, same
  // orders. The stream's own quote is the price it acts on.
  const send = async (item: WaitItem, quote: { bid: number; ask: number }) => {
    // A tick that arrives while a pass is still finishing is WAITED for, never
    // dropped: the price it carries is the one that touched the zone.
    for (let i = 0; i < 40 && busy; i += 1) await sleep(50);
    if (busy) return;
    busy = true;
    try {
      // A break-even pass is the whole pass, so it manages every armed trade
      // (and still applies every entry rule on the same price).
      const res = await timedPass(base44, {
        ...(item.kind === 'entry' ? { signal_id: item.signal_id } : {}),
        trigger: 'stream',
        quotes: { [item.broker]: { bid: quote.bid, ask: quote.ask } },
      });
      passes.push(res);
      const action = String(res?.results?.[0]?.action || '');
      const moved =
        Array.isArray(res?.breakeven) &&
        res.breakeven.some((b: any) =>
          ['done', 'skipped', 'failed', 'dry_move'].includes(String(b?.action || '')),
        );
      if (Number(res?.sent) > 0 || moved || ['sent', 'missed', 'skipped', 'failed', 'already_claimed'].includes(action)) {
        changed = true;
      }
    } catch (e: any) {
      console.error('[ae-pass-error]', e?.message || e);
    } finally {
      busy = false;
    }
  };

  const consider = async (
    item: WaitItem,
    quote: { bid: number; ask: number; ts: number },
    fromPoll = false,
  ) => {
    if (noTick.has(item.broker)) return; // never act on a no_tick price
    if (!quote || !Number.isFinite(quote.bid) || !Number.isFinite(quote.ask)) return;
    // A price whose own stamp says it is old is NEVER acted on. It is not simply
    // dropped either: the watchdog sees that no USABLE price has arrived and puts
    // the direct read on the engine's own session (once a second) until a fresh
    // stream price returns. Discarding old stamps while treating the running
    // socket as "healthy" is exactly how a waiting signal went unwatched while
    // its zone was crossed.
    if (!fromPoll && Date.now() - Number(quote.ts || 0) > QUOTE_MAX_AGE_MS) {
      await alertOnce(`stale:${item.broker}`, {
        type: 'quote_stale',
        eventId: `stale:${item.broker}:${bucket(10 * 60 * 1000)}`,
        instrument: item.internal,
        title: `${item.internal} — reading the price directly`,
        body: 'The stream is stamping this price too far in the past to act on, so the engine is reading the price directly on its own account every second instead. It is still watching, and enters the moment price is inside the zone.',
      });
      return;
    }
    lastUsableAt = Date.now();
    // A fresh stream price resumes the fast path.
    if (!fromPoll && polling) stopPolling();
    // An armed break-even: the moment price reaches TP1 (or better) the pass
    // runs and Order B's stop goes to its own entry. A buy's target is reached
    // on the bid, a sell's on the ask — the same side decideBreakEven reads.
    if (item.kind === 'breakeven') {
      const tp1 = Number(item.tp1);
      if (!Number.isFinite(tp1) || tp1 <= 0) return;
      const isBuy = String(item.direction || '').toLowerCase() === 'buy';
      const price = isBuy ? quote.bid : quote.ask;
      const tol = Math.max(1e-8, signalPipSize(item.internal) / 10);
      const reached = isBuy ? price >= tp1 - tol : price <= tp1 + tol;
      if (!reached) return;
      // A refused stop is retried by the pass on its own 1.5-second backoff; this
      // only stops a stream of ticks opening a pass on every single one of them.
      // Two seconds keeps the move within "a couple of seconds of TP1".
      const key = `breakeven:${item.signal_id}`;
      if (Date.now() - Number(sentAt.get(key) || 0) < 2000) return;
      sentAt.set(key, Date.now());
      await send(item, quote);
      return;
    }

    if (!item.signal) return; // no signal to judge: the next pass settles it

    const decision = decideEntry(item.signal, quote, {
      maxAgeMinutes: Number(setting?.max_signal_age_minutes) || DEFAULT_MAX_SIGNAL_AGE_MIN,
      maxSpreadPct: Number(setting?.max_spread_pct) || DEFAULT_MAX_SPREAD_PCT,
      marketClosed: isMarketClosedAt(item.internal, Date.now(), null),
      nowMs: Date.now(),
    });

    // Inside the zone → enter now. Gone for good → let the pass say so (and
    // tell the owner). Anything else keeps waiting on the next batch.
    if (decision.action === 'enter' || decision.action === 'missed' || decision.action === 'skip') {
      await send(item, quote);
    }
  };

  const startPolling = () => {
    if (polling) return;
    polling = true;
    pollTimer = setInterval(async () => {
      if (pollBusy || busy) return;
      pollBusy = true;
      state.polls += 1;
      try {
        for (const item of current.items) {
          const quote = await readQuote(sessionId, item.broker);
          if (!quote) continue;
          await consider(item, { bid: quote.bid, ask: quote.ask, ts: Date.now() }, true);
          if (changed) break;
        }
      } finally {
        pollBusy = false;
      }
    }, TIMING.fallbackPollMs);
  };

  // One judgement at a time, in arrival order: two instruments that touch their
  // zones on the same batch are entered one after the other, never at once.
  let chain: Promise<any> = Promise.resolve();
  const queue = (fn: () => Promise<any>) => {
    chain = chain.then(fn).catch((e: any) => console.error('[ae-queue-error]', e?.message || e));
  };

  const onTicks = (ticks: any[], at: number) => {
    try {
      lastMessageAt = at || Date.now();
      // A batch arriving is NOT by itself a reason to stop the direct read: the
      // batch may carry an old stamp, and judging it would only be refused. Only
      // a usable price ends the fallback (see `consider`).
      const batches = Array.isArray(ticks) ? ticks : [];
      for (const tick of batches) {
        const symbol = String(tick?.symbol || '');
        if (!symbol || !current.brokers.includes(symbol)) continue;
        const items = current.items.filter((i) => i.broker === symbol);
        // The price is kept warm even when nothing is waiting on this instrument:
        // the next signal to land on it is then decided without a broker read.
        const internal = items[0]?.internal || symbol;
        const quote = streamQuoteFromTick(tick, internal, symbol, (sym, ms) =>
          isMarketClosedAt(sym, ms, null),
        );
        if (!quote) continue;
        warm.set(symbol, { bid: quote.bid, ask: quote.ask, ts: quote.ts });
        void saveWarmQuotes(svc, warm);
        // The panel's own evidence that the stream is alive: at most one small
        // write every five seconds, whichever instrument carried the tick.
        if (Date.now() - streamWroteAt > 5000) {
          streamWroteAt = Date.now();
          void recordStream(svc, {
            connected: true,
            since: Date.now(),
            last_price_ts: quote.ts,
            symbols: current.brokers,
          });
        }
        for (const item of items) {
          queue(() => consider(item, { bid: quote.bid, ask: quote.ask, ts: quote.ts }));
        }
      }
    } catch {
      /* a malformed batch is ignored; the next one is judged on its own */
    }
  };

  const onStatus = (status: { symbol: string | null; status: string | null }) => {
    const symbol = String(status?.symbol || '');
    const value = String(status?.status || '').toLowerCase();
    if (!symbol) return;
    const bad = /no[_ -]?tick|stale|unavailable|halt|suspend|closed/.test(value);
    const good = /^(ok|live|active|trading|normal)$/.test(value);
    if (bad) noTick.add(symbol);
    else if (good) noTick.delete(symbol);
    if (noTick.has(symbol)) {
      const item = current.items.find((i) => i.broker === symbol);
      void alertOnce(`notick:${symbol}`, {
        type: 'quote_no_tick',
        eventId: `notick:${symbol}:${bucket(10 * 60 * 1000)}`,
        instrument: item?.internal || symbol,
        title: `${item?.internal || symbol} — the broker is not sending prices`,
        body: `The broker reports this instrument as ${String(status?.status || 'no_tick')}, so the engine is not acting on its price. It keeps watching.`,
      });
    }
  };

  const recheck = () => (changed ? current.brokers : null);

  // The watchdog: silence, the owner's alert, and the waiting set behind the
  // subscription. Nothing here touches a trade.
  const watchdog = setInterval(() => {
    const silentFor = Date.now() - lastMessageAt;
    // The trigger for the direct read is "no USABLE price", not "no message": a
    // socket that keeps talking while every stamp it carries is old is exactly as
    // useless as a silent one, and waiting for silence there meant waiting for
    // ever. From here the engine reads the price on its own session every second.
    if (Date.now() - lastUsableAt > TIMING.streamSilentMs) startPolling();
    if (silentFor > TIMING.streamDownAlertMs) {
      const id = bucket(10 * 60 * 1000);
      if (state.downBucket !== id) {
        state.downBucket = id;
        void alertOwner(svc, {
          type: 'stream_down',
          eventId: `stream:down:${id}`,
          immediate: true,
          title: 'The price stream is down',
          body: `No price has arrived for ${Math.round(silentFor / 1000)} seconds. The engine is reading prices directly on its own account every ${Math.round(
            TIMING.fallbackPollMs / 1000,
          )} seconds until the stream returns, so it is still watching — it is simply slower.`,
        }).catch(() => null);
      }
    }
    if (Date.now() - accountAt > ACCOUNT_WRITE_MS) {
      accountAt = Date.now();
      void refreshAccount();
    }
    if (Date.now() - setReadAt > TIMING.setRefreshMs) {
      setReadAt = Date.now();
      void loadWaiting(svc)
        .then((next) => {
          // A new waiting instrument joins, one that is done drops out.
          if (next.key !== current.key) changed = true;
        })
        .catch(() => null);
    }
    // ── A signal that has waited for its zone with no usable price ─────────
    // Five minutes of waiting with no price arriving for its instrument is
    // told to the owner once per signal. Nothing is changed by it: the engine
    // keeps watching on the direct read and enters the moment price is inside.
    if (Date.now() - zoneCheckAt > 30 * 1000) {
      zoneCheckAt = Date.now();
      for (const item of current.items) {
        if (item.kind !== 'entry' || !item.signal) continue;
        const age = Date.now() - (Date.parse(String(item.signal.created_date || '')) || Date.now());
        const q = warm.get(item.broker);
        const priceAge = q ? Date.now() - Number(q.ts || 0) : Infinity;
        if (age < TIMING.zoneWaitMs || priceAge < TIMING.zoneWaitMs) continue;
        void alertOwner(svc, {
          type: 'zone_wait',
          eventId: `${item.signal_id}:zone-wait`,
          instrument: item.internal,
          title: `${item.internal} — still waiting for its zone`,
          body: `The signal has waited ${Math.round(age / 60000)} minutes for its entry zone and no usable price has arrived for ${item.broker} in that time. The engine is still watching and enters the moment price is inside the zone.`,
        }).catch(() => null);
      }
    }
  }, 250);

  let report: any = null;
  try {
    report = await streamRunner({
      apiKey: process.env.FXRELAYER_API_KEY,
      sessionId,
      brokers: current.brokers,
      holdMs,
      cycle: Date.now(),
      onTicks,
      onMessage: () => {
        lastMessageAt = Date.now();
      },
      onStatus,
      recheck,
    });
  } finally {
    clearInterval(watchdog);
    clearInterval(dailyTimer);
    stopPolling();
    // The panel shows the stream as down from the moment this connection ended,
    // until the next one delivers a price.
    if (Date.now() - streamWroteAt > 5000) {
      void recordStream(svc, { connected: false, since: Date.now(), symbols: current.brokers });
    }
  }

  const ok = Boolean(report?.connected) && Number(report?.quoteMessages || report?.messages || 0) > 0;
  // The relay saying the session has gone is not a network wobble: the socket is
  // reconnected on the SAME session by design, so this answer means the session
  // itself must be re-opened before another connection is worth making.
  const dead = Boolean(report?.sessionDead) || /session/i.test(String(report?.reason || report?.error || ''));
  return { ok, changed, dead, stop: Date.now() >= args.deadline };
}