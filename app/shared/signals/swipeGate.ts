// The swipe gate — one implementation shared by the live order path and the
// dry-run walker.
//
// Every signal swipe walks the same gate, in parallel stages: the signal read,
// the channel entitlement, the duplicate-order lock, the quote row and the
// zone-exit marker all run at once, so the only serial work left is the zone
// check itself. The quote is reused straight out of the shared cache when it
// already holds a fresh-enough row (the freshness threshold never moves), and
// otherwise fetched from the broker at the moment of the swipe — a stale
// screen can never get past it. A quote that cannot be read refuses the
// swipe: it is never guessed. Every leg is timed and logged.

import { refreshQuoteForSwipe } from '../../shared/fxrelayer/liveFeed.ts';
import { groupAccess, signalVisible } from './access.ts';
import { entryVerdict, readZone } from './zone.ts';
import { resolveBrokerSymbol, type SymbolResolution } from '../../shared/fxrelayer/symbolResolve.ts';
import { ENTRY_OPEN_STATUSES, REENTRY_REASONS, REENTRY_WINDOW_MIN, REENTRY_WINDOW_MS, entryClosedReason } from './reentry.ts';

export const QUOTE_MAX_AGE_MS = 10 * 1000;
// The newest signal on a pair holds the entry; every older signal on that pair
// is locked for good (rule two). One small read, in the gate's parallel stage.
async function newestOnPair(base44: any, pair: string) {
  try {
    const page = await base44.asServiceRole.entities.Signal.filter(
      { pair, archived: { $ne: true } },
      { sort: '-created_date', limit: 1, fields: ['id', 'created_date'] },
    );
    return (page?.items ?? page ?? [])[0] || null;
  } catch {
    return null;
  }
}

export interface GateQuote {
  mid: number;
  bid: number | null;
  ask: number | null;
  age_ms: number;
  broker_symbol: string | null;
}

export interface GateTiming {
  net_ms: number | null;        // swipe (client) → server received
  parallel_ms: number | null;   // the parallel stage: signal, entitlement, dup lock, quote row, zone marker
  entitlement_ms: number | null; // the channel / permission reads alone
  resolve_ms: number | null;    // 0 when the signal carries its pre-resolved broker symbol
  quote_ms: number | null;      // 0 when the shared cache answered
  quote_reused: boolean;
  quote_age_ms: number | null;
  gate_ms: number | null;       // server received → gate verdict
}

export interface GateResult {
  ok: boolean;
  error: string | null;
  signal?: any;
  resolution?: SymbolResolution;
  quote?: GateQuote | null;
  timing: GateTiming;
}

// A signal's entry-zone marker — the row whose `key` IS the signal's id (its
// own record id is a different value, so the marker is read by key).
async function zoneMarkerFor(base44: any, signalId: string) {
  try {
    const page = await base44.asServiceRole.entities.ZoneGate.filter({ key: signalId }, { limit: 1 });
    return (page?.items ?? page ?? [])[0] || null;
  } catch {
    return null;
  }
}

async function readQuoteRow(base44: any, symbol: string): Promise<{ row: any; ageMs: number | null }> {
  try {
    const page = await base44.asServiceRole.entities.QuoteCache.filter({ symbol }, { limit: 1 });
    const row = (page?.items ?? page ?? [])[0] || null;
    const age = row?.synced_at != null ? Date.now() - Number(row.synced_at) : null;
    return { row, ageMs: age };
  } catch {
    return { row: null, ageMs: null };
  }
}

// The quote stage of the gate: reuse the shared cache's row when it is fresh
// enough, otherwise fetch ONE quote straight from the broker through the
// board's shared session — then run the entry-zone and return-window checks
// against the quote in hand. Every instrument takes this same path.
export async function quoteStage(
  base44: any,
  internalPair: string,
  brokerSymbol: string,
  zoneMin: number | null,
  zoneMax: number | null,
  direction: string,
  signalId: string | null,
  preRead?: { row: any; ageMs: number | null } | null,
  zoneMarker?: any | null,
  // The signal's own stop loss: the entry's safety limit. Absent on a chart
  // zone, which carries no stop in its zone check.
  stopLoss: number | null = null,
  // The swipe is only ever allowed while the price is INSIDE the entry zone.
  // The looser "not in profit" rule is never enough on its own: card and gate
  // offer and refuse on the same edge, with the same tolerance.
  requireInZone: boolean = false,
): Promise<{
  ok: boolean;
  error?: string;
  quote?: GateQuote;
  quote_ms?: number | null;
  quote_reused?: boolean;
  quote_age_ms?: number | null;
}> {
  let mid: number | null = null;
  let bid: number | null = null;
  let ask: number | null = null;
  let ageMs: number | null = null;
  let brokerName: string | null = null;
  let reused = false;
  let quoteMs: number | null = null;

  const row = preRead?.row ?? null;
  const rowAge = preRead ? preRead.ageMs : null;
  if (row && rowAge !== null && rowAge <= QUOTE_MAX_AGE_MS) {
    // The shared cache already holds a fresh-enough quote — reuse it for the
    // gate instead of fetching again. The freshness threshold never moves.
    mid = Number(row.mid);
    bid = Number(row.bid);
    ask = Number(row.ask);
    ageMs = rowAge;
    brokerName = row.broker_symbol || null;
    reused = true;
    quoteMs = 0;
    console.log(`[gate] ${new Date().toISOString()} quote REUSED ${internalPair} mid=${mid} age=${(rowAge / 1000).toFixed(1)}s (no fetch)`);
  } else {
    const fresh = await refreshQuoteForSwipe(base44, internalPair, brokerSymbol);
    quoteMs = fresh.fetchedMs;
    if (!fresh.quote) {
      console.log(`[gate] ${new Date().toISOString()} quote fetch failed for ${internalPair} (${brokerSymbol}) after ${fresh.fetchedMs ?? 'n/a'}ms: ${fresh.error}`);
      return {
        ok: false,
        error: `The broker price for ${internalPair} is unavailable right now — nothing was placed. Try again in a moment.`,
        quote_ms: quoteMs,
        quote_reused: false,
        quote_age_ms: null,
      };
    }
    console.log(`[gate] ${new Date().toISOString()} fresh quote ${internalPair} (${brokerSymbol}) mid=${fresh.quote.mid} fetched in ${fresh.fetchedMs}ms`);
    mid = Number(fresh.quote.mid);
    bid = fresh.quote.bid;
    ask = fresh.quote.ask;
    ageMs = 0;
    brokerName = fresh.quote.broker_symbol;
  }
  if (!Number.isFinite(mid)) {
    return {
      ok: false,
      error: `The broker price for ${internalPair} is unavailable right now — nothing was placed. Try again in a moment.`,
      quote_ms: quoteMs,
      quote_reused: reused,
      quote_age_ms: ageMs,
    };
  }

  // The gate's entry check — the one shared rule (zone.ts): entry is open for
  // anything that is not in profit. A buy may enter at or below the top of the
  // zone (inside it or below it); a sell at or above the bottom. Beyond the
  // profit side the entry is closed, and so is a price at or through the stop.
  // Judged on the price a market order would fill at (ask for a buy, bid for a
  // sell). A broken zone is refused, never guessed.
  const quote: GateQuote = { mid, bid, ask, age_ms: ageMs ?? 0, broker_symbol: brokerName };
  if (zoneMin !== null || zoneMax !== null) {
    const verdict = entryVerdict(
      { entry_min: zoneMin, entry_max: zoneMax, direction, stop_loss: stopLoss },
      quote,
      internalPair,
    );
    if (!verdict.ok) {
      return {
        ok: false,
        error: verdict.error,
        quote,
        quote_ms: quoteMs,
        quote_reused: reused,
        quote_age_ms: ageMs,
      };
    }
    if (!verdict.open) {
      return {
        ok: false,
        error: verdict.message,
        quote,
        quote_ms: quoteMs,
        quote_reused: reused,
        quote_age_ms: ageMs,
      };
    }
    if (requireInZone && verdict.state !== 'in') {
      return {
        ok: false,
        error: `${internalPair} is outside its entry zone right now — the swipe is only offered while price is inside the zone, so nothing was placed.`,
        quote,
        quote_ms: quoteMs,
        quote_reused: reused,
        quote_age_ms: ageMs,
      };
    }
  }
  if (signalId) {
    const gate = zoneMarker ?? (await zoneMarkerFor(base44, signalId));
    const leftAt = gate?.zone_left_at != null ? Number(gate.zone_left_at) : null;
    if (leftAt !== null && Date.now() - leftAt > REENTRY_WINDOW_MS) {
      return {
        ok: false,
        error: `Price returned to the entry zone after the ${REENTRY_WINDOW_MIN}-minute re-entry window had passed — entry to this signal is closed for good.`,
        quote,
        quote_ms: quoteMs,
        quote_reused: reused,
        quote_age_ms: ageMs,
      };
    }
  }
  return {
    ok: true,
    quote,
    quote_ms: quoteMs,
    quote_reused: reused,
    quote_age_ms: ageMs,
  };
}

// The full gate for a signal swipe, in parallel stages — then the zone check.
// Nothing before the order waits on anything it does not need, and nothing is
// skipped: entitlement, symbol resolution and the quote all run, just together.
export async function runGate(
  base44: any,
  args: {
    user: any;
    signalId: string;
    bodySymbol: string;
    side: string;
    swipe_received_at?: string | null;
  },
): Promise<GateResult> {
  const t0 = Date.now();
  const receivedMs = args.swipe_received_at ? Date.parse(args.swipe_received_at) : NaN;
  const timing: GateTiming = {
    net_ms: Number.isFinite(receivedMs) ? Math.max(0, t0 - receivedMs) : null,
    parallel_ms: null,
    entitlement_ms: null,
    resolve_ms: null,
    quote_ms: null,
    quote_reused: false,
    quote_age_ms: null,
    gate_ms: null,
  };
  const symUpper = String(args.bodySymbol).toUpperCase().replace(/[^A-Z0-9]/g, '');
  // The entitlement reads are timed on their own, inside the same parallel
  // stage — they run beside the signal read, never in front of it.
  let entitlementMs: number | null = null;
  const accessRead = (async () => {
    const started = Date.now();
    try {
      return await groupAccess(base44.asServiceRole, args.user);
    } finally {
      entitlementMs = Date.now() - started;
    }
  })();
  const [sig, access, rowRead, zoneMarker, dupPage, newestPage] = await Promise.all([
    base44.asServiceRole.entities.Signal.get(args.signalId).catch(() => null),
    accessRead,
    readQuoteRow(base44, String(args.bodySymbol).toUpperCase()),
    zoneMarkerFor(base44, args.signalId),
    // Every entry this member holds — live (queued/sent) and already entered
    // (closed) — so a re-entry by someone who has had this signal is refused.
    base44.asServiceRole.entities.AutoCopyOrder.filter(
      { owner_user_id: args.user.id, status: { $in: ['queued', 'sent', 'closed', 'pending_limit'] } },
      { limit: 200 },
    ),
    // Rule two's read: the newest signal on the swiped pair. The client sends
    // the signal's own pair, so this lands on the right one in the same batch.
    newestOnPair(base44, String(args.bodySymbol).toUpperCase()),
  ]);
  timing.parallel_ms = Date.now() - t0;
  timing.entitlement_ms = entitlementMs;
  const refuse = (error: string): GateResult => {
    timing.gate_ms = Date.now() - t0;
    console.log(`[gate] ${new Date().toISOString()} REFUSED signal=${args.signalId} net=${timing.net_ms ?? 'n/a'}ms parallel=${timing.parallel_ms}ms gate=${timing.gate_ms}ms — ${error.slice(0, 140)}`);
    return { ok: false, error, signal: sig ?? null, timing };
  };
  if (!sig) return refuse('This signal no longer exists — swipe refused.');
  // Rule one's limit, checked at the moment of the swipe: an entry is open
  // while the signal has reached at most TP1. From TP2 — and for anything
  // settled — the entry is finished, window or no window.
  if (!ENTRY_OPEN_STATUSES.has(String(sig.status))) {
    return refuse(`${entryClosedReason(sig.status) || REENTRY_REASONS.settled} — swipe refused.`);
  }
  // Channel entitlement: checked here, on the server, before anything reaches
  // the broker — unchanged by the speed work.
  if (!signalVisible(sig, access, args.user.id)) return refuse('This signal is not available to your group — swipe refused.');

  const postedAt = Date.parse(sig?.created_date || '');
  const orders = (dupPage?.items ?? dupPage ?? []) as any[];
  // This member's own entries on this signal, by its own id: a live trade, a
  // swipe still settling, or a closed one.
  const mine = orders.filter(
    (o) => o.signal_id === args.signalId && ['queued', 'sent', 'closed'].includes(String(o.status)),
  );
  const mineLive = mine.filter((o) => ['queued', 'sent'].includes(String(o.status)));
  const isLimitSignal = String(sig.order_type || '') === 'Limit';
  // A limit order is SET once: a second swipe would stack a second pending order.
  if (isLimitSignal && orders.some((o) => o.signal_id === args.signalId && String(o.status) === 'pending_limit')) {
    return refuse('You already have a limit order set on this signal — it is waiting for price to reach it.');
  }
  // A member who has already been in this signal and closed it never re-enters
  // it, even inside its zone and inside its window.
  if (mine.some((o) => String(o.status) === 'closed')) {
    return refuse(`${REENTRY_REASONS.entered} — this signal is already on your record.`);
  }
  // A signal may be taken as many times as the member wants — every swipe is its
  // own position, with its own record and its own intent — while its entry is
  // still open. There is NO cap. The one thing that blocks the next position is
  // an entry that is still SETTLING: a swipe the broker has not answered yet is
  // not yet a position, and a second swipe on top of it would be a duplicate of
  // the same action rather than a deliberate new one.
  const settling = mineLive.find((o) => String(o.status) !== 'sent');
  if (settling) {
    return refuse('Your last entry on this signal is still settling — let it fill before adding another position.');
  }
  // Anything ELSE live on this pair — another signal's trade, or a chart trade
  // with no signal link — still closes the swipe.
  const live = orders.find(
    (o) =>
      ['queued', 'sent'].includes(String(o.status)) &&
      (!Number.isFinite(postedAt) || new Date(o.created_date) >= new Date(postedAt)) &&
      o.signal_id !== args.signalId &&
      !isLimitSignal &&
      String(o.pair || '').toUpperCase().replace(/[^A-Z0-9]/g, '') === symUpper &&
      String(o.direction || '').toLowerCase() === String(args.side).toLowerCase()
  );
  if (live) return refuse('This signal already has a queued or live trade — it can only be placed once.');

  // Rule two: a newer signal on the same pair locks every older one for good,
  // whatever its zone, window or TP state.
  const pairKey = String(sig.pair || args.bodySymbol);
  const newest = String(sig.pair || '') === String(args.bodySymbol)
    ? ((newestPage?.items ?? newestPage ?? []) as any[])[0] || null
    : await newestOnPair(base44, pairKey);
  // A limit order and a market signal never lock each other out: a limit waits
  // for price while market signals come and go on the same pair.
  const sameClass = newest ? (String(newest.order_type || '') === 'Limit') === isLimitSignal : true;
  if (newest && newest.id !== sig.id && sameClass) {
    const newestMs = Date.parse(String(newest.created_date || ''));
    const postedMs = Date.parse(String(sig.created_date || ''));
    if (!Number.isFinite(newestMs) || !Number.isFinite(postedMs) || newestMs >= postedMs) {
      return refuse(`${REENTRY_REASONS.newer} — a newer ${pairKey} signal has taken this pair's entry.`);
    }
  }

  const internalPair = String(sig.pair || args.bodySymbol).toUpperCase();
  let rowReadFinal = rowRead;
  let resolution: SymbolResolution;
  if (sig.broker_symbol) {
    // Pre-resolved when the signal was stored — no symbol-list read on the
    // swipe path at all.
    resolution = { ok: true, brokerSymbol: String(sig.broker_symbol), klass: null, digits: null };
    timing.resolve_ms = 0;
  } else {
    const resolveStarted = Date.now();
    resolution = await resolveBrokerSymbol(base44.asServiceRole, internalPair);
    timing.resolve_ms = Date.now() - resolveStarted;
  }
  if (!resolution.ok) return refuse(resolution.reason || 'Instrument could not be resolved.');
  if (internalPair !== String(args.bodySymbol).toUpperCase()) {
    // The signal's own pair differs from what the client swiped — re-read the
    // quote row for the signal's pair; the zone always follows the signal.
    rowReadFinal = await readQuoteRow(base44, internalPair);
  }

  // The one shared zone rule: the range between the two stored numbers,
  // whichever order they were written in. A missing, zero or non-numeric bound
  // is a broken zone — the swipe is refused outright, never allowed through.
  const zone = readZone(sig.entry_min, sig.entry_max, internalPair);
  if (!zone.ok) return refuse(zone.error);

  const stopLoss = Number.isFinite(Number(sig.stop_loss)) && Number(sig.stop_loss) > 0 ? Number(sig.stop_loss) : null;
  // A limit order is SET at its own price and waits for the market to come to it,
  // so the in-zone check does not apply; the broker judges the price itself.
  if (isLimitSignal) {
    timing.gate_ms = Date.now() - t0;
    console.log(`[gate] ${new Date().toISOString()} PASS (limit order, no zone check) signal=${args.signalId} pair=${internalPair} → ${resolution.brokerSymbol} gate=${timing.gate_ms}ms`);
    return { ok: true, error: null, signal: sig, resolution, quote: null, timing };
  }
  // In zone or nothing: every swipe — the first and the hundredth — walks the
  // same gate on the same edge.
  const stage = await quoteStage(base44, internalPair, resolution.brokerSymbol as string, zone.lo, zone.hi, String(sig.direction || args.side), args.signalId, rowReadFinal, zoneMarker, stopLoss, true);
  timing.quote_ms = stage.quote_ms ?? null;
  timing.quote_reused = Boolean(stage.quote_reused);
  timing.quote_age_ms = stage.quote_age_ms ?? null;
  const quoteSummary = timing.quote_reused
    ? `reused ${((timing.quote_age_ms ?? 0) / 1000).toFixed(1)}s-old cache row (no fetch)`
    : `fetched in ${timing.quote_ms ?? 'n/a'}ms`;
  if (!stage.ok) {
    timing.gate_ms = Date.now() - t0;
    console.log(`[gate] ${new Date().toISOString()} REFUSED signal=${args.signalId} pair=${internalPair} net=${timing.net_ms ?? 'n/a'}ms parallel=${timing.parallel_ms}ms quote=${quoteSummary} resolve=${timing.resolve_ms}ms gate=${timing.gate_ms}ms — ${String(stage.error).slice(0, 140)}`);
    return { ok: false, error: stage.error || 'The entry gate refused this swipe.', signal: sig, resolution, quote: stage.quote ?? null, timing };
  }
  timing.gate_ms = Date.now() - t0;
  console.log(`[gate] ${new Date().toISOString()} PASS signal=${args.signalId} pair=${internalPair} → ${resolution.brokerSymbol} mid=${stage.quote?.mid} net=${timing.net_ms ?? 'n/a'}ms parallel=${timing.parallel_ms}ms quote=${quoteSummary} resolve=${timing.resolve_ms}ms gate=${timing.gate_ms}ms`);
  return { ok: true, error: null, signal: sig, resolution, quote: stage.quote ?? null, timing };
}