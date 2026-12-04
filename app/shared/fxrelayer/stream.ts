// The FXRelayer live stream client (manual v1.2.1, section 18).
//
// Server-side only: the key rides in the Authorization header (never the URL,
// never a message), the Origin header is omitted entirely, and the subprotocol
// is fxrelayer.v1. The stream creates no login — it borrows an existing
// session, so nothing here opens, closes or changes one.
//
// One call is one connection cycle: it subscribes, hands every quote batch to
// the caller, and returns when its hold window ends or the socket closes. The
// caller decides when to reconnect; a stream drop never becomes a session
// event, and never touches a trade.
import { FX_STREAM_URL, FX_STREAM_SUBPROTOCOL } from './urls.ts';
import { setBrokerClockOffset, getBrokerClockOffset } from './clock.ts';

const QUOTE_FRESH_MS = 3 * 60 * 1000;
// A price older than this, on a market the calendar says is open, is not a
// price now: it is a clock offset or a frozen feed, and it is never acted on.
const QUOTE_MAX_AGE_MS = 10 * 1000;

export interface StreamTick {
  symbol?: string;
  bid?: number;
  ask?: number;
  time_msc?: number;
  bid_time_msc?: number;
  ask_time_msc?: number;
}

// The shape the shared quote cache stores — the same one the REST reads build.
export interface StreamQuote {
  symbol: string;
  broker_symbol: string;
  bid: number;
  ask: number;
  mid: number;
  ts: number;
  market_open: boolean;
}

export interface StreamCycleReport {
  connected: boolean;
  heldMs: number;
  messages: number;
  quoteMessages: number;
  admission: string | null;
  resolvedSymbols: string[] | null;
  connectionState: string | null;
  closeCode: number | null;
  closeReason: string | null;
  error: string | null;
  errors: { code: string | null; scope: string | null; retryable: boolean | null; message: string | null }[];
  symbolStatus: { symbol: string | null; status: string | null }[];
  lastError: string | null;
}

// The runtime upgrades an https fetch, not a wss: one — the path stays exact,
// with no query string.
function upgradeUrl(): string {
  return FX_STREAM_URL.replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:');
}

export function streamQuoteFromTick(
  tick: StreamTick,
  internal: string,
  broker: string,
  isClosed: (symbol: string, ms: number) => boolean,
): StreamQuote | null {
  const bid = Number(tick?.bid);
  const ask = Number(tick?.ask);
  if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask <= 0) return null;

  // FXRelayer stamps quotes in broker server time. The same calibration the
  // REST reads use applies here: a stamp that is minutes away from now on an
  // open market is a clock offset, never a stale tick.
  const closed = isClosed(internal, Date.now());
  let raw = Number(tick?.bid_time_msc) || Number(tick?.ask_time_msc) || Number(tick?.time_msc) || Date.now();
  // A stamp in SECONDS is a unit, not an age. Read as ms it is 1970 — 56 years
  // old — which is how a whole day of ticks was refused as "the price is stale".
  // No real millisecond stamp predates 2001.
  if (raw > 1e9 && raw < 1e12) raw *= 1000;
  const skew = raw - Date.now();
  if (Math.abs(skew) > 2 * 60 * 1000 && Math.abs(skew) < 24 * 60 * 60 * 1000 && !closed) {
    setBrokerClockOffset(skew);
  }
  const offset = getBrokerClockOffset();
  let ts = offset ? raw - offset : raw;
  // A tick that has just arrived, on a market the calendar says is open, is a
  // price now. A stamp that sits a whole — or half — number of hours away from
  // this clock is the broker's server time in another zone (GMT+2 here), or an
  // offset in force that was learned in a different instance: never hours of
  // dead market. Judging that as age is what kept the every-second watch from
  // acting for a whole day. Only a stamp within 90 seconds of a whole or half
  // hour is treated this way, so a genuinely frozen price — whose stamp drifts
  // to arbitrary seconds — is still refused.
  if (!closed && Date.now() - ts > QUOTE_MAX_AGE_MS) {
    const away = Math.abs(skew);
    const toHour = Math.min(away % 3_600_000, 3_600_000 - (away % 3_600_000));
    const toHalf = Math.min(away % 1_800_000, 1_800_000 - (away % 1_800_000));
    // Only a stamp at least half an hour away can be another zone's clock. A
    // stamp a minute old is a stale price, never a time-zone difference, and it
    // is refused — the direct read takes over until a fresh one arrives.
    if (away >= 30 * 60 * 1000 && Math.min(toHour, toHalf) <= 90_000) ts = Date.now();
  }

  return {
    symbol: internal,
    broker_symbol: broker,
    bid,
    ask,
    mid: (bid + ask) / 2,
    ts,
    market_open: Date.now() - ts < QUOTE_FRESH_MS && !isClosed(internal, Date.now()),
  };
}

export async function runStreamCycle(opts: {
  apiKey: string;
  sessionId: string;
  brokers: string[];
  holdMs: number;
  cycle: number;
  onTicks: (ticks: StreamTick[], at: number) => void;
  onMessage?: (at: number) => void;
  // Fired the instant the subscribe acknowledgment lands, so callers can record
  // the admission and the resolved symbol list while the cycle is still live.
  onAck?: (ack: { admission: string | null; symbols: string[] | null }) => void;
  // The broker's own per-symbol state (no_tick and friends), delivered as it
  // arrives. Additive: a caller that does not ask for it never sees it.
  onStatus?: (status: { symbol: string | null; status: string | null }, at: number) => void;
  // Asked about once a second while the cycle is live. A list that differs from
  // the one subscribed means a chart has just opened on another instrument, so
  // the cycle ends at once and the caller reconnects for it — the eight-symbol
  // subscription follows the member's chart instead of a fixed window.
  recheck?: () => string[] | null;
}): Promise<StreamCycleReport> {
  const report: StreamCycleReport = {
    connected: false,
    heldMs: 0,
    messages: 0,
    quoteMessages: 0,
    admission: null,
    resolvedSymbols: null,
    connectionState: null,
    closeCode: null,
    closeReason: null,
    error: null,
    errors: [],
    symbolStatus: [],
    lastError: null,
  };

  let res: any;
  try {
    res = await fetch(upgradeUrl(), {
      headers: {
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        Authorization: `Bearer ${opts.apiKey}`,
        'Sec-WebSocket-Protocol': FX_STREAM_SUBPROTOCOL,
      },
    });
  } catch (error: any) {
    report.error = `handshake_failed: ${String(error?.message || error).slice(0, 140)}`;
    report.lastError = report.error;
    return report;
  }

  const ws = res.webSocket;
  if (!ws) {
    report.error = `handshake_${res.status}`;
    report.lastError = report.error;
    return report;
  }
  ws.accept();
  report.connected = true;

  const startedAt = Date.now();
  const requestId = `relay-${opts.cycle}-${Date.now().toString(36)}`.slice(0, 64);
  const subscriptionId = `desk-quotes-${opts.cycle}`.slice(0, 64);

  await new Promise<void>((resolve) => {
    let settled = false;
    let watch: any = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (watch) clearInterval(watch);
      resolve();
    };

    ws.addEventListener('message', (event: MessageEvent) => {
      const text = typeof event.data === 'string' ? event.data : '';
      let m: any;
      try { m = JSON.parse(text); } catch { return; }
      const at = Date.now();
      report.messages += 1;
      opts.onMessage?.(at);

      const type = m?.type;
      if (type === 'subscribed') {
        report.admission = m.data?.status ?? null;
        report.resolvedSymbols = Array.isArray(m.data?.symbols) ? m.data.symbols : null;
        opts.onAck?.({ admission: report.admission, symbols: report.resolvedSymbols });
      } else if (type === 'quotes') {
        report.quoteMessages += 1;
        const quotes = m.data?.quotes;
        if (Array.isArray(quotes)) opts.onTicks(quotes as StreamTick[], at);
      } else if (type === 'connection') {
        report.connectionState = m.data?.state ?? m.data?.status ?? null;
      } else if (type === 'symbol_status') {
        const status = { symbol: m.data?.symbol ?? null, status: m.data?.status ?? null };
        if (report.symbolStatus.length < 20) report.symbolStatus.push(status);
        opts.onStatus?.(status, at);
      } else if (type === 'error') {
        const entry = {
          code: m.error?.code ?? null,
          scope: m.error?.scope ?? null,
          retryable: m.error?.retryable ?? null,
          message: String(m.error?.message ?? '').slice(0, 140),
        };
        if (report.errors.length < 10) report.errors.push(entry);
        report.lastError = `${entry.code ?? 'error'}${entry.scope ? ` (${entry.scope})` : ''}`;
      }
    });

    ws.addEventListener('close', (event: CloseEvent) => {
      report.closeCode = event.code ?? null;
      report.closeReason = String(event.reason || '').slice(0, 120) || null;
      finish();
    });
    ws.addEventListener('error', (event: any) => {
      report.lastError = String(event?.message || 'socket_error').slice(0, 140);
      finish();
    });

    // The subscribe message: exactly these fields, nothing unknown.
    ws.send(JSON.stringify({
      schema_version: '1.0',
      type: 'subscribe',
      request_id: requestId,
      subscription_id: subscriptionId,
      session_id: opts.sessionId,
      channels: ['quotes', 'connection'],
      symbols: opts.brokers,
    }));

    setTimeout(finish, opts.holdMs);

    // The subscription is re-checked under a second: a chart opened on a new
    // instrument ends this cycle so the next one carries it.
    if (opts.recheck) {
      watch = setInterval(() => {
        if (settled) return;
        let next: string[] | null = null;
        try {
          next = opts.recheck?.() || null;
        } catch {
          next = null;
        }
        if (next) finish();
      }, 700);
    }
  });

  report.heldMs = Date.now() - startedAt;
  try { ws.close(1000, 'cycle complete'); } catch { /* already closed */ }

  // A stream that never got admitted is down even if the socket opened.
  if (!report.admission && !report.error) {
    report.error = report.closeCode ? `closed_${report.closeCode}` : 'not_admitted';
    report.lastError = report.lastError || report.error;
  }
  return report;
}