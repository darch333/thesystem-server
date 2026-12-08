// The scheduled FXRelayer live-stream relay.
//
// One run holds the stream for most of a five-minute window, subscribes for the
// curated instrument list, and writes every quote batch into the shared quote
// cache through the ONE writer the REST path already uses — so the swipe gate,
// the board and every chart read the same rows, whichever source filled them.
//
// Rules this function lives by (manual v1.2.1, section 18):
// • the stream is server-side only; the key travels in the Authorization header
// • it creates no login: an existing session is reused and never re-opened,
//   closed or changed here — a stream drop is a stream problem, never an
//   account event
// • it reconnects before the five-minute function limit, with increasing delays
//   and jitter, and never bursts subscriptions
// • REST polling stays the fallback: nothing below stops it, and a stale stream
//   simply lets the cache rows age out into the REST path
// • quotes are sampled values, never ticks — they touch the quote cache only and
//   never build or correct candle history
// • it places no orders and changes no signal, trade or account record
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { secrets } from 'base44:runtime';
import { CORE_BOARD, loadUniverse, resolveSymbol, resolveBoardSession, requestedSymbolsByRecency, hydrateRequested } from '../../shared/fxrelayer/universe.ts';
import { persistQuotesToCache, activeSignalPairs } from '../../shared/fxrelayer/liveFeed.ts';
import { runStreamCycle, streamQuoteFromTick, type StreamQuote, type StreamTick } from '../../shared/fxrelayer/stream.ts';
import { isMarketClosedAt } from '../../shared/market/hours.ts';

const STATUS_KEY = 'relay';
const DEFAULT_HOLD_MS = 240 * 1000; // 4 minutes, inside the 5-minute limit
// 270 s on Base44 (5-minute function limit); our own server has no such limit, so RELAY_MAX_HOLD_MS can lift it.
const MAX_HOLD_MS = Math.max(270, Number(process.env.RELAY_MAX_HOLD_S) || 270) * 1000;
const MIN_HOLD_MS = 10 * 1000;
const STATUS_WRITE_MS = 5 * 1000;
// Each flush is one shared-cache write, and the platform pushes every write to
// the open tabs — so this interval IS the tick the members see. Kept short so a
// price reaches the chart about a second after the broker prints it.
const FLUSH_MS = Math.max(200, Number(process.env.RELAY_FLUSH_MS) || 1200);
const FLUSH_MAX_SYMBOLS = 8;
// Instruments the broker's stream refused (invalid_symbol), kept out of the subscription for a while: ONE bad name makes the whole
// subscription fail, which silently took every chart's live price down.
const badSymbols = new Map<string, number>();
const STALE_MS = 90 * 1000; // no message for this long = the stream is stale (runs hold 4 of every 5 minutes)
const BACKOFF_BASE_MS = 1000;
const BACKOFF_MAX_MS = 30 * 1000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

    const apiKey = secrets.get('FXRELAYER_API_KEY');
    if (!apiKey) return Response.json({ error: 'FXRELAYER_API_KEY is not set' }, { status: 400 });

    const body = await req.json().catch(() => ({}));
    const holdMs = Math.min(Math.max(Number(body?.hold_ms) || DEFAULT_HOLD_MS, MIN_HOLD_MS), MAX_HOLD_MS);
    const runStartedAt = Date.now();
    const deadline = runStartedAt + holdMs;

    // ── The subscription list ─────────────────────────────────────────────────
    // EIGHT SYMBOLS, THE MEMBER'S CHART FIRST. The stream carries a handful of
    // instruments, so the order is the whole point: whatever chart was opened
    // most recently leads, then the other instruments still on screen, then the
    // core board and any pair with a live signal. The list is rebuilt under a
    // second while the cycle runs, so opening a chart moves the stream onto it
    // in about a second rather than at the end of a four-minute window.
    const signalPairs = await activeSignalPairs(base44);
    const u = await loadUniverse(base44);
    let brokers: string[] = [];
    let byBroker = new Map<string, any>();

    const pickBrokers = (): boolean => {
      const wanted: string[] = Array.from(new Set([
        ...requestedSymbolsByRecency(),
        ...CORE_BOARD,
        ...signalPairs,
      ])).slice(0, FLUSH_MAX_SYMBOLS);
      const entries = wanted
        .map((s: string) => resolveSymbol(u, s) || { internal: String(s).toUpperCase(), broker: String(s).toUpperCase(), klass: 'other', digits: 2, unlisted: true })
        .filter((e: any) => e?.broker && !e.unlisted && !((badSymbols.get(String(e.broker).toUpperCase()) ?? 0) > Date.now()));
      const nextBrokers: string[] = entries.map((e: any) => String(e.broker));
      // Membership is what decides a reconnect — the recency order shuffles as
      // prices are read and must never be mistaken for a new subscription.
      const before = new Set(brokers.map((b) => b.toUpperCase()));
      const after = new Set(nextBrokers.map((b) => b.toUpperCase()));
      const changed = before.size !== after.size || [...after].some((b) => !before.has(b));
      byBroker = new Map<string, any>(entries.map((e: any) => [String(e.broker).toUpperCase(), e]));
      brokers = nextBrokers;
      return changed;
    };

    await hydrateRequested(base44);
    pickBrokers();

    if (!brokers.length) {
      return Response.json({ error: 'No instruments to subscribe to' }, { status: 400 });
    }

    // ── Reuse the existing REST session; never open, close or change one ──────
    const sessionId = await resolveBoardSession(base44);
    if (!sessionId) {
      await base44.asServiceRole.entities.RelayStreamStatus.upsert([{
        key: STATUS_KEY,
        connected: false,
        fallback_active: true,
        last_error: 'no existing session available — REST fallback',
        run_started_at: new Date(runStartedAt).toISOString(),
        updated_at: new Date().toISOString(),
      }], { key: 'key' }).catch(() => null);
      return Response.json({ connected: false, error: 'No existing FXRelayer session available; REST path continues' }, { status: 200 });
    }

    // ── Live state ────────────────────────────────────────────────────────────
    const latest = new Map<string, StreamQuote>();
    let connected = false;
    let reconnects = 0;
    let messages = 0;
    let quoteMessages = 0;
    let lastMessageAt = 0;
    let lastError: string | null = null;
    let lastCloseCode: number | null = null;
    let admission: string | null = null;
    let resolvedSymbols: string[] | null = null;
    let lastStatusAt = 0;
    let lastFlushAt = 0;
    let flushing = false;
    let statusing = false;
    let deliveredLastRun = false;
    let statusError: string | null = null;
    let statusPromise: Promise<any> = Promise.resolve();

    const writeStatus = (force: boolean): Promise<any> => {
      const now = Date.now();
      if (!force && now - lastStatusAt < STATUS_WRITE_MS) return statusPromise;
      if (!force && statusing) return statusPromise;
      lastStatusAt = now;
      statusing = true;
      // Connected means the stream is delivering right now, or the run that
      // just finished delivered and its last message is still fresh.
      const live = Boolean(lastMessageAt) && now - lastMessageAt < STALE_MS;
      const up = (connected || deliveredLastRun) && live;
      statusPromise = base44.asServiceRole.entities.RelayStreamStatus.upsert([{
        key: STATUS_KEY,
        connected: up,
        last_message_ms: lastMessageAt || null,
        message_rate: Number((messages / Math.max(1, (now - runStartedAt) / 1000)).toFixed(2)),
        reconnect_count: reconnects,
        fallback_active: !up,
        admission,
        symbols: resolvedSymbols || brokers,
        close_code: lastCloseCode,
        last_error: lastError,
        run_started_at: new Date(runStartedAt).toISOString(),
        updated_at: new Date(now).toISOString(),
      }], { key: 'key' })
        .then((row: any) => { statusError = null; return row; })
        .catch((error: any) => { statusError = String(error?.message || error).slice(0, 160); return null; })
        .finally(() => { statusing = false; });
      return statusPromise;
    };

    // The one shared write path — the same rows the REST reads fill.
    const flush = (force: boolean) => {
      const now = Date.now();
      if (flushing) return;
      if (!force && now - lastFlushAt < FLUSH_MS) return;
      lastFlushAt = now;
      const batch = [...latest.values()];
      if (!batch.length) return;
      flushing = true;
      persistQuotesToCache(base44, batch)
        .catch((error: any) => { lastError = `cache_write: ${String(error?.message || error).slice(0, 100)}`; })
        .finally(() => { flushing = false; });
    };

    const onTicks = (ticks: StreamTick[]) => {
      for (const tick of ticks) {
        const broker = String(tick?.symbol || '').toUpperCase();
        const entry = byBroker.get(broker);
        if (!entry) continue; // only the curated instruments, by exact broker name
        const quote = streamQuoteFromTick(tick, entry.internal, String(entry.broker), isMarketClosedAt);
        if (quote) latest.set(entry.internal, quote);
      }
      flush(false);
      writeStatus(false);
    };

    // ── Connection cycles until the run's own deadline ────────────────────────
    let cycle = 0;
    while (Date.now() < deadline - 2000) {
      const remaining = deadline - Date.now();
      cycle += 1;
      // The persisted request list is re-read (throttled inside), so a chart
      // opened on another instance — the member's own tab — is picked up here.
      await hydrateRequested(base44);
      pickBrokers();
      const subscribedAt = Date.now();
      const report = await runStreamCycle({
        apiKey,
        sessionId,
        brokers,
        holdMs: remaining,
        cycle,
        onTicks,
        onMessage: (at: number) => {
          messages += 1;
          lastMessageAt = at;
          connected = true;
        },
        onAck: (ack: { admission: string | null; symbols: string[] | null }) => {
          // Recorded the moment it arrives: the panel should never wait for the
          // window to close to learn what the subscription was admitted as.
          if (ack.admission) admission = ack.admission;
          if (ack.symbols?.length) resolvedSymbols = ack.symbols;
          writeStatus(true);
        },
        // A chart opened on a new instrument since this cycle subscribed: end
        // the cycle (one handshake, about a second) and take it in. The grace
        // window keeps a burst of switches from thrashing the connection.
        recheck: () => {
          if (Date.now() - subscribedAt < 3000) return null;
          return pickBrokers() ? brokers : null;
        },
      });

      connected = false;
      deliveredLastRun = report.quoteMessages > 0;
      quoteMessages += report.quoteMessages;
      if (report.admission) {
        admission = report.admission;
        resolvedSymbols = report.resolvedSymbols || resolvedSymbols;
      }
      if (report.closeCode) lastCloseCode = report.closeCode;
      if (report.lastError) lastError = report.lastError;
      if (report.connectionState) admission = admission || report.connectionState;
      // A refused symbol: name it if the broker did, otherwise keep every non-core symbol out for a few minutes so the core board flows.
      if (report.quoteMessages === 0 && report.errors.some((e) => /invalid_symbol/i.test(String(e.code || '')))) {
        const msgs = report.errors.map((e) => String(e.message || '')).join(' ').toUpperCase();
        const named = brokers.filter((b) => msgs.includes(b.toUpperCase()));
        const coreBrokers = new Set(CORE_BOARD.map((c) => String(resolveSymbol(u, c)?.broker || c).toUpperCase()));
        const drop = named.length ? named : brokers.filter((b) => !coreBrokers.has(b.toUpperCase()));
        drop.forEach((b) => badSymbols.set(b.toUpperCase(), Date.now() + (named.length ? 30 : 3) * 60 * 1000));
        console.log(`[relayStream] broker refused a symbol; keeping out: ${drop.join(',')} :: ${report.errors.map((e) => e.message).join(' | ').slice(0, 200)}`);
      }
      flush(true);
      writeStatus(true);

      if (Date.now() >= deadline - 2000) break;

      // Increasing delay with jitter — never a tight reconnect loop. A cycle
      // that was admitted and delivered quotes resets the ladder.
      const delivered = report.quoteMessages > 0;
      if (delivered) reconnects = reconnects;
      else reconnects += 1;
      const step = delivered ? 0 : reconnects;
      const backoff = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * Math.pow(2, Math.min(step, 5)));
      const jitter = Math.floor(Math.random() * 600);
      if (!delivered || report.error) {
        await sleep(Math.min(backoff + jitter, Math.max(1000, deadline - Date.now() - 2000)));
      }
    }

    flush(true);
    await statusPromise; // drain any in-flight status write
    await writeStatus(true); // the closing snapshot is always the last word

    return Response.json({
      connected: Boolean(lastMessageAt && Date.now() - lastMessageAt < STALE_MS),
      session_reused: true,
      symbols: resolvedSymbols || brokers,
      admission,
      cycles: cycle,
      reconnects,
      messages,
      quote_messages: quoteMessages,
      message_rate: Number((messages / Math.max(1, (Date.now() - runStartedAt) / 1000)).toFixed(2)),
      last_message_ms: lastMessageAt || null,
      last_close_code: lastCloseCode,
      last_error: lastError,
      status_error: statusError,
      held_seconds: Math.round((Date.now() - runStartedAt) / 1000),
    });
  } catch (error: any) {
    return Response.json({ error: error?.message || 'relay stream failed' }, { status: 500 });
  }
}