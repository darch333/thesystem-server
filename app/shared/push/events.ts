// THE ONE PLACE A NOTIFICATION IS BUILT AND SENT.
//
// Three events reach it: a new desk signal, a new market-scanner signal, and a
// trade opening on a 10x Challenge account. Each is published once per event id,
// fanned out to every member with that type switched on, and never allowed to
// become a flood:
//
//   • the first event of a kind for a member inside the window is sent straight
//     away;
//   • anything else inside that window is held and sent as ONE summary by the
//     flush pass a minute later;
//   • an event the backend only catches up with after downtime is dropped, never
//     sent late;
//   • a push that fails is a log line — the signal, the scanner and the trade are
//     untouched.
import { sendWebPush } from './webpush.ts';
import { KIND_PREF, ledgerToday, ledgerRow, addRows, listeners, prefsFor, rowsOf, subsFor } from './store.ts';

// How long one member's window for one kind stays closed after a send.
export const WINDOW_MS = 45_000;
// Anything older than this is a catch-up, not news.
export const STALE_MS = 3 * 60_000;

export const URLS = {
  desk: '/dashboard?section=signals',
  scanner: '/dashboard?section=caught',
  challenge: '/dashboard?section=challenge',
  trades: '/dashboard?section=autocopier',
  deskupdate: '/dashboard?section=signals&desk=1',
};

// The three alert kinds that belong to one member's OWN open copied trade.
// They are never broadcast: each one is sent to that member's own devices, and
// none of them changes anything on the account.
export const TRADE_KINDS = ['breakeven', 'target', 'stoprisk'];

const LABEL = {
  desk: 'desk signal',
  scanner: 'scanner signal',
  challenge: '10x Challenge trade',
  breakeven: 'break-even reminder',
  target: 'reached target',
  stoprisk: 'stop warning',
  deskupdate: 'trader update',
};
const PAIR = {
  desk: 'Desk signal',
  scanner: 'Scanner signal',
  challenge: '10x Challenge',
  breakeven: 'Break-even reminder',
  target: 'Target reached',
  stoprisk: 'Stop warning',
  deskupdate: 'Trader update',
};

const up = (v: any) => String(v || '').trim().toUpperCase();

// NOTHING THAT IDENTIFIES AN ACCOUNT, A CLIENT OR A SESSION. Only the
// instrument and the direction — exactly what the page itself shows everyone.
export function messageFor(kind: string, ev: any) {
  const instrument = up(ev?.instrument).slice(0, 24) || 'Market';
  const direction = /^(sell|short)$/i.test(String(ev?.direction || '')) ? 'SELL' : 'BUY';
  const detail = String(ev?.detail || '').slice(0, 40);
  if (kind === 'breakeven') {
    return {
      title: `${instrument} ${direction}`,
      body: 'Break-even reminder — your stop is still the original one. Nothing was moved.',
      url: URLS.trades,
      tag: `breakeven:${instrument}`,
    };
  }
  if (kind === 'target') {
    return {
      title: `${instrument} ${direction}`,
      body: `Target reached${detail ? ` · ${detail}` : ''}`,
      url: URLS.trades,
      tag: `target:${instrument}`,
    };
  }
  if (kind === 'stoprisk') {
    return {
      title: `${instrument} ${direction}`,
      body: 'Price is closing on your stop',
      url: URLS.trades,
      tag: `stoprisk:${instrument}`,
    };
  }
  if (kind === 'deskupdate') {
    return {
      title: `${ev?.trader ? String(ev.trader).slice(0, 24) + ' · ' : ''}${instrument} ${direction}`,
      body: String(ev?.text || 'Your trader posted an update').slice(0, 140),
      url: URLS.deskupdate,
      tag: `deskupdate:${instrument}:${direction}`,
    };
  }
  if (kind === 'challenge') {
    return {
      title: `${instrument} ${direction}`,
      body: 'A 10x Challenge trade just opened',
      url: URLS.challenge,
      tag: `challenge:${instrument}:${direction}`,
    };
  }
  if (kind === 'scanner') {
    return {
      title: `${instrument} ${direction}`,
      body: `Scanner signal${detail ? ` · ${detail}` : ''}`,
      url: URLS.scanner,
      tag: `scanner:${instrument}:${direction}`,
    };
  }
  // A limit order is named as one, in the title and the body, so nobody takes it
  // for a signal that is live at market right now.
  if (ev?.limit === true) {
    return {
      title: `${instrument} ${direction} LIMIT`,
      body: `Limit order signal${detail ? ` · ${detail}` : ''}`,
      url: URLS.desk,
      tag: `desk:${instrument}:${direction}:limit`,
    };
  }
  return {
    title: `${instrument} ${direction}`,
    body: `Desk signal${detail ? ` · ${detail}` : ''}`,
    url: URLS.desk,
    tag: `desk:${instrument}:${direction}`,
  };
}

function summaryFor(kind: string, count: number) {
  const many = count === 1 ? LABEL[kind] : `${LABEL[kind]}s`;
  return {
    title: `${count} new ${many}`,
    body: `${PAIR[kind]} — tap to open`,
    url: URLS[kind],
    tag: `digest:${kind}`,
  };
}

// Sends are batched six at a time, the same ceiling the app's other outbound
// work uses. A device the push service says is gone is retired on the spot.
async function deliver(svc: any, targets: any[], message: any, kind: string) {
  let sent = 0;
  let failed = 0;
  let gone = 0;
  const logRows: any[] = [];
  const deadIds: string[] = [];
  for (let i = 0; i < targets.length; i += 6) {
    const batch = targets.slice(i, i + 6);
    const results = await Promise.allSettled(
      batch.map((t) =>
        sendWebPush(
          { endpoint: t.sub.endpoint, p256dh: t.sub.p256dh, auth: t.sub.auth },
          { title: message.title, body: message.body, url: message.url, tag: message.tag, at: Date.now() },
          { ttl: kind === 'challenge' ? 1800 : 900, urgency: kind === 'desk' || kind === 'deskupdate' ? 'high' : 'normal' },
        ),
      ),
    );
    results.forEach((res, index) => {
      const target = batch[index];
      const value = res.status === 'fulfilled' ? res.value : { ok: false, gone: false, error: 'send threw' };
      if (value.ok) sent += 1;
      else failed += 1;
      if (value.gone) {
        gone += 1;
        deadIds.push(target.sub.id);
      }
      logRows.push(
        ledgerRow(`push:log:${kind}:${target.sub.id}:${Date.now()}:${index}`, {
          instrument: message.title,
          reason: value.ok ? 'sent' : value.gone ? 'retired' : 'failed',
          value: { kind, device: target.sub.device_label || '', error: value.ok ? '' : String(value.error || '').slice(0, 120) },
        }),
      );
    });
  }
  if (deadIds.length) {
    await svc.entities.PushSubscription
      .bulkUpdate(deadIds.map((id) => ({ id, active: false, invalid_at: new Date().toISOString(), invalid_reason: 'gone' })))
      .catch(() => null);
  }
  await addRows(svc, logRows);
  return { sent, failed, gone };
}

export async function publish(svc: any, ev: any) {
  const now = Date.now();
  const kind = String(ev?.kind || '');
  if (!['desk', 'scanner', 'challenge'].includes(kind)) return { ok: false, error: 'unknown kind' };
  const eventId = String(ev?.eventId || '').slice(0, 120);
  if (!eventId) return { ok: false, error: 'eventId is required' };

  const ledger = await ledgerToday(svc);
  const seen = new Set(ledger.map((r: any) => String(r.run_id || '')));
  const eventKey = `push:evt:${kind}:${eventId}`;
  if (seen.has(eventKey)) return { ok: true, duplicate: true, sent: 0, failed: 0, queued: 0 };

  const at = Number(ev?.at) || now;
  if (now - at > STALE_MS) {
    await addRows(svc, [
      ledgerRow(eventKey, {
        instrument: ev?.instrument,
        reason: 'stale_skipped',
        value: { kind, age_ms: now - at },
      }),
    ]);
    return { ok: true, stale: true, sent: 0, failed: 0, queued: 0 };
  }

  const message = messageFor(kind, ev);
  const people = await listeners(svc, kind);
  const windowId = Math.floor(now / WINDOW_MS);
  const logRows: any[] = [
    ledgerRow(eventKey, { instrument: ev?.instrument, reason: 'event', value: { kind, recipients: people.length } }),
  ];
  const targets: any[] = [];
  let queued = 0;

  for (const person of people) {
    const winKey = `push:win:${kind}:${person.userId}:${windowId}`;
    if (seen.has(winKey)) {
      // Inside the window: hold it for the one summary instead of a second buzz.
      const qKey = `push:q:${kind}:${person.userId}:${eventId}`;
      if (!seen.has(qKey)) {
        seen.add(qKey);
        queued += 1;
        logRows.push(ledgerRow(qKey, { instrument: ev?.instrument, reason: 'queued', value: { kind, userId: person.userId } }));
      }
      continue;
    }
    seen.add(winKey);
    logRows.push(ledgerRow(winKey, { instrument: ev?.instrument, reason: 'window', value: { kind, userId: person.userId } }));
    for (const sub of person.subs) targets.push({ person, sub });
  }

  await addRows(svc, logRows);
  const result = await deliver(svc, targets, message, kind);
  return { ok: true, kind, event: eventKey, recipients: people.length, queued, ...result };
}

// The summary pass: every held-back event of one kind for one member becomes a
// single notification. Runs on a schedule, and is safe to run twice — a held
// row is marked digested before it can be picked up again.
export async function flushDigests(svc: any) {
  const now = Date.now();
  const ledger = await ledgerToday(svc);
  const held = ledger.filter((r: any) => r.reason === 'queued');
  const groups = new Map<string, any[]>();
  for (const row of held) {
    const parts = String(row.run_id || '').split(':');
    // push:q:<kind>:<user>:<eventId>
    if (parts[1] !== 'q' || parts.length < 5) continue;
    const kind = parts[2];
    const userId = parts[3];
    const created = Date.parse(row.created_date || '') || now;
    if (now - created < WINDOW_MS) continue;
    const key = `${kind}:${userId}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(row);
  }

  const done: any[] = [];
  for (const [key, rows] of groups) {
    const [kind, userId] = key.split(':');
    const prefs: any = await prefsFor(svc, userId);
    const prefField = KIND_PREF[kind] || 'signals_desk';
    const subs = await subsFor(svc, userId);
    let sent = 0;
    let failed = 0;
    if (prefs[prefField] !== false && subs.length) {
      const res = await deliver(svc, subs.map((sub: any) => ({ sub })), summaryFor(kind, rows.length), kind);
      sent = res.sent;
      failed = res.failed;
    }
    await svc.entities.RepairLog
      .bulkUpdate(rows.map((r: any) => ({ id: r.id, reason: 'digested', bars: rows.length })))
      .catch(() => null);
    done.push({ kind, user: userId, held: rows.length, sent, failed });
  }
  return { ok: true, groups: done.length, done };
}

// The three event entry points. Each swallows every failure: a phone that could
// not be reached never costs the signal, the scanner row or the trade.
export async function notifyDeskSignal(svc: any, signal: any) {
  try {
    if (!signal?.id) return null;
    const isLimit = String(signal.order_type || '') === 'Limit';
    const isSell = String(signal.direction || signal.type || '').toLowerCase() === 'sell';
    return await publish(svc, {
      kind: 'desk',
      eventId: String(signal.id),
      instrument: signal.pair || signal.symbol,
      direction: signal.direction || signal.type,
      detail: signal.entry_min || signal.entry ? `${isLimit ? 'Limit' : 'Entry'} ${isLimit && !isSell ? signal.entry_max : signal.entry_min ?? signal.entry}` : '',
      limit: isLimit,
      at: Date.parse(signal.created_date || '') || Date.now(),
    });
  } catch {
    return null;
  }
}

export async function notifyScannerSignals(svc: any, rows: any[]) {
  const out: any[] = [];
  const today = Date.now();
  for (const row of (rows || []).slice(0, 12)) {
    try {
      const eventId = String(
        row.signal_key ||
          `${row.symbol}:${row.timeframe}:${row.direction}:${row.candle_time || row.opened_at || today}`,
      );
      out.push(
        await publish(svc, {
          kind: 'scanner',
          eventId,
          instrument: row.symbol,
          direction: row.direction,
          detail: [row.timeframe, row.state].filter(Boolean).join(' · '),
          at: Number(row.candle_time) || Date.parse(row.opened_at || '') || today,
        }),
      );
    } catch {
      /* one row never stops the rest */
    }
  }
  return out;
}

export async function notifyChallengeTrade(svc: any, trade: any) {
  try {
    const ticket = String(trade?.ticket || trade?.id || '');
    if (!ticket) return null;
    return await publish(svc, {
      kind: 'challenge',
      eventId: `chal:${ticket}:${up(trade?.symbol)}`,
      instrument: trade?.symbol,
      direction: trade?.direction,
      at: Number(trade?.at) || Date.now(),
    });
  } catch {
    return null;
  }
}

// ── the member's own trade alerts ────────────────────────────────────────────
//
// A breach, a target or a stop warning belongs to ONE member, so this path never
// fans out: it reads that member's own devices, uses the same three ledger
// guards and the same 45-second window, and sends nothing to anyone else. A dry
// run reads exactly the same things and writes nothing at all, so a count can be
// taken without a single notification leaving the building.
export async function notifyTradeAlert(svc: any, alert: any) {
  try {
    const kind = String(alert?.kind || '');
    if (!TRADE_KINDS.includes(kind)) return { ok: false, error: 'unknown kind' };
    const userId = String(alert?.userId || '');
    const eventId = String(alert?.eventId || '').slice(0, 120);
    if (!userId || !eventId) return { ok: false, error: 'userId and eventId are required' };

    const now = Date.now();
    const at = Number(alert?.at) || now;
    const dryRun = alert?.dryRun === true;
    if (now - at > STALE_MS) return { ok: true, stale: true, sent: 0, queued: 0 };

    const prefs: any = await prefsFor(svc, userId);
    if (prefs[KIND_PREF[kind]] === false) return { ok: true, off: true, recipients: 0, sent: 0, queued: 0 };

    const ledger = await ledgerToday(svc);
    const seen = new Set(ledger.map((r: any) => String(r.run_id || '')));
    const eventKey = `push:evt:${kind}:${userId}:${eventId}`;
    if (seen.has(eventKey)) return { ok: true, duplicate: true, recipients: 0, sent: 0, queued: 0 };

    const subs = await subsFor(svc, userId);
    const message = messageFor(kind, alert);
    const windowId = Math.floor(now / WINDOW_MS);
    const winKey = `push:win:${kind}:${userId}:${windowId}`;

    if (dryRun) {
      // Count only: no claim, no ledger line, no send.
      const queued = seen.has(winKey) ? 1 : 0;
      return { ok: true, dry_run: true, kind, recipients: subs.length, would_send: queued ? 0 : subs.length, queued };
    }

    const rows: any[] = [
      ledgerRow(eventKey, { instrument: alert?.instrument, reason: 'event', value: { kind, recipients: subs.length } }),
    ];
    let queued = 0;
    let targets: any[] = [];
    if (seen.has(winKey)) {
      const qKey = `push:q:${kind}:${userId}:${eventId}`;
      if (!seen.has(qKey)) {
        queued = 1;
        rows.push(ledgerRow(qKey, { instrument: alert?.instrument, reason: 'queued', value: { kind, userId } }));
      }
    } else {
      seen.add(winKey);
      rows.push(ledgerRow(winKey, { instrument: alert?.instrument, reason: 'window', value: { kind, userId } }));
      targets = subs.map((sub: any) => ({ sub }));
    }

    await addRows(svc, rows);
    const result = await deliver(svc, targets, message, kind);
    return { ok: true, kind, recipients: subs.length, queued, ...result };
  } catch {
    return null;
  }
}

const num = (v: any): number | null => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);

// The watch: reads the member's own open copied trades and the app's cached
// quotes, and raises the three reminders. READ ONLY — no order is placed or
// amended, no stop or target is ever moved, and the break-even message is a
// reminder the member acts on themselves.
export async function tradeAlertsFor(svc: any, opts: any = {}) {
  const dryRun = opts?.dryRun === true;
  const only = String(opts?.userId || '');
  const now = Date.now();

  const page = await svc.entities.AutoCopyOrder
    .filter({ status: 'sent' }, { limit: 400, sort: '-created_date' })
    .catch(() => null);
  const trades = rowsOf(page).filter((o: any) => o?.owner_user_id && (!only || String(o.owner_user_id) === only));
  if (!trades.length) return { ok: true, dry_run: dryRun, trades: 0, raised: 0, alerts: [] };

  const quotePage = await svc.entities.QuoteCache.filter({}, { limit: 500 }).catch(() => null);
  const quotes = new Map<string, any>();
  for (const q of rowsOf(quotePage)) {
    if (q?.symbol) quotes.set(up(q.symbol), q);
    if (q?.broker_symbol) quotes.set(up(q.broker_symbol), q);
  }

  const raised: any[] = [];
  for (const o of trades) {
    const pair = up(o.pair);
    const q = quotes.get(pair);
    if (!q) continue;
    const buy = !/^(sell|short)$/i.test(String(o.direction || ''));
    const price = num(buy ? q.bid ?? q.mid : q.ask ?? q.mid);
    const stop = num(o.stop_loss);
    const lo = num(o.entry_min);
    const hi = num(o.entry_max);
    const entry = lo != null && hi != null ? (lo + hi) / 2 : lo ?? hi;
    if (price == null || stop == null || entry == null) continue;
    const risk = Math.abs(entry - stop);
    if (!(risk > 0)) continue;

    const base = { userId: String(o.owner_user_id), instrument: pair, direction: buy ? 'buy' : 'sell', at: now, dryRun };
    const key = String(o.broker_ticket || o.id);

    const tp = num(o.target_price) ?? num(o.tp1);
    if (tp != null && (buy ? price >= tp : price <= tp)) {
      raised.push({ ...base, kind: 'target', eventId: `${key}:target`, detail: `Target ${tp}` });
    }

    const moved = buy ? price - entry : entry - price;
    const stopStillOriginal = buy ? stop < entry : stop > entry;
    if (moved >= risk && stopStillOriginal && o.be_on !== true && o.breakeven !== true) {
      raised.push({ ...base, kind: 'breakeven', eventId: `${key}:breakeven` });
    }

    const left = buy ? price - stop : stop - price;
    if (left > 0 && left <= risk * 0.25) {
      raised.push({ ...base, kind: 'stoprisk', eventId: `${key}:stoprisk` });
    }
  }

  const alerts: any[] = [];
  for (const a of raised.slice(0, 60)) {
    const res: any = await notifyTradeAlert(svc, a);
    if (res) alerts.push({ kind: a.kind, instrument: a.instrument, user: a.userId, ...res });
  }
  return { ok: true, dry_run: dryRun, trades: trades.length, raised: raised.length, alerts };
}
// ── the trader's live updates, sent to the members who took THAT trade ──────
//
// When the trader says take partials, move to break even, move the stop, close,
// or that a target / the stop was hit, every member who copied that signal and
// still has it open gets one push. Nobody else does. Reads only: nothing is
// placed, moved or closed from here, the member acts on it in the Desk tab.
const KIND_TEXT: Record<string, (r: any) => string> = {
  close_all: () => 'Trader says close the trade',
  sl_hit: () => 'Stop hit',
  be_hit: () => 'Stopped at break even',
  close_if: (r) => `Trader: close if price passes ${r.price ?? 'the level'}`,
  add_entry: () => 'Trader says take more entries',
  move_sl: (r) => (r.price ? `Trader moved the stop to ${r.price}` : 'Trader moved the stop'),
  move_be: () => 'Trader says move your stop to break even',
  partials: () => 'Trader says take partials',
  tp_hit: (r) => `${(r.tps || []).length ? `TP${(r.tps || []).join(' & ')}` : 'Target'} hit${r.pips ? ` · ${r.pips > 0 ? '+' : ''}${r.pips} pips` : ''}`,
};
const KIND_ORDER = ['close_all', 'close_if', 'sl_hit', 'be_hit', 'move_sl', 'move_be', 'partials', 'add_entry', 'tp_hit'];

export function deskUpdateText(read: any): string {
  const kinds = (read?.kinds || []).filter((k: string) => KIND_TEXT[k]);
  const ordered = KIND_ORDER.filter((k) => kinds.includes(k)).slice(0, 2);
  if (!ordered.length) return '';
  const text = ordered.map((k) => KIND_TEXT[k](read)).join(' · ');
  return read?.conditional ? `${text} (if you are holding)` : text;
}

export async function deskUpdateOwners(svc: any, signalId: string): Promise<string[]> {
  const owners = new Set<string>();
  const [copies, execs] = await Promise.all([
    svc.entities.AutoCopyOrder.filter({ signal_id: signalId }, { limit: 500 }).catch(() => null),
    svc.entities.AutoExecOrder.filter({ signal_id: signalId }, { limit: 500 }).catch(() => null),
  ]);
  for (const o of rowsOf(copies)) {
    if (o?.owner_user_id && !o.closed_at && String(o.status) === 'sent') owners.add(String(o.owner_user_id));
  }
  for (const o of rowsOf(execs)) {
    if (o?.owner_user_id && !o.closed_at && String(o.status) === 'sent') owners.add(String(o.owner_user_id));
  }
  return [...owners];
}

export async function notifyDeskUpdate(svc: any, ev: any) {
  try {
    const text = deskUpdateText(ev);
    const signalId = String(ev?.signalId || '');
    const messageKey = String(ev?.messageKey || '').slice(0, 120);
    if (!text || !signalId || !messageKey) return { ok: true, skipped: true, sent: 0 };
    const now = Date.now();
    const at = Number(ev?.at) || now;
    if (now - at > STALE_MS) return { ok: true, stale: true, sent: 0 };
    const owners = await deskUpdateOwners(svc, signalId);
    if (!owners.length) return { ok: true, recipients: 0, sent: 0 };

    const ledger = await ledgerToday(svc);
    const seen = new Set(ledger.map((r: any) => String(r.run_id || '')));
    const message = messageFor('deskupdate', { instrument: ev.instrument, direction: ev.direction, text, trader: ev.trader });
    const rows: any[] = [];
    const targets: any[] = [];
    for (const userId of owners) {
      const eventKey = `push:evt:deskupdate:${userId}:${messageKey}`;
      if (seen.has(eventKey)) continue;
      const prefs: any = await prefsFor(svc, userId);
      if (prefs[KIND_PREF.deskupdate] === false) continue;
      const subs = await subsFor(svc, userId);
      rows.push(ledgerRow(eventKey, { instrument: ev.instrument, reason: 'event', value: { kind: 'deskupdate', recipients: subs.length } }));
      for (const sub of subs) targets.push({ sub });
    }
    await addRows(svc, rows);
    const result = await deliver(svc, targets, message, 'deskupdate');
    return { ok: true, recipients: owners.length, ...result };
  } catch {
    return null;
  }
}
