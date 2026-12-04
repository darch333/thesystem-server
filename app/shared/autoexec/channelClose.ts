// ── Auto execution: a channel reply that closes a pair ──────────────────────
//
// The desk's channel is the same channel the signals come in on — there is no
// second listener and no second route. A message is recognised as a close ONLY
// when all three of these are true:
//
//   (a) it is a REPLY to an earlier message in that chat,
//   (b) it says "Trade closed" AND "closed at" AND "pips" (any case),
//   (c) the message it replies to resolves to exactly ONE signal.
//
// Nothing is ever guessed from a symbol or from "the latest signal": if the
// replied-to message does not resolve to exactly one signal, nothing at all
// happens and the outcome is logged as "close message not matched".
//
// The message is claimed in AutoExecEvent under close:<chat id>:<message id>
// BEFORE anything else, so a repeat delivery or an edit of the same message can
// never close the same pair twice.

import { pageOf, readSetting } from './store.ts';
import { closeRowLegs, openTicketsOf } from './engineClose.ts';
import { EVENT_KEY, readEvent, writeEvent, readEvents } from './events.ts';

export const CLOSE_REASON = 'Closed by channel update';

// The close shape, and the pips the message itself quotes. A missing number
// still closes — "pips" is the marker — but the pips are then left blank
// rather than invented.
export function parseCloseMessage(text: any): { pips: number | null } | null {
  const raw = String(text ?? '');
  const low = raw.toLowerCase();
  if (!low.includes('trade closed')) return null;
  if (!low.includes('closed at')) return null;
  if (!low.includes('pips')) return null;
  const m = raw.match(/([+-]?\d+(?:[.,]\d+)?)\s*pips/i);
  const pips = m ? Number(String(m[1]).replace(',', '.')) : null;
  return { pips: Number.isFinite(pips as number) ? (pips as number) : null };
}

// Close the engine's open legs for one signal and record the outcome on the
// message's own event row.
async function closeNow(args: {
  svc: any;
  sessionId: string;
  key: string;
  signalId: string;
  rows: any[];
  messageId: string | null;
  pips: number | null;
  dry?: boolean;
}) {
  const { svc, sessionId, key, signalId, rows, messageId, pips, dry } = args;
  let closed = 0;
  let left = 0;
  for (const row of rows) {
    const res = await closeRowLegs(svc, sessionId, row, { reason: CLOSE_REASON, messageId, pips, dry });
    closed += res.closed.length;
    left += res.left.length;
  }
  const confirmedAt = new Date().toISOString();
  // Nothing closed and nothing left open: the broker's own list confirms every
  // leg was already gone. That is "nothing open", never a failed close.
  const nothing = !closed && !left;
  await writeEvent(svc, key, {
    status: nothing ? 'nothing_open' : left ? 'partial' : closed ? 'closed' : 'failed',
    signal_id: signalId,
    legs_closed: closed,
    reason: CLOSE_REASON,
    pips,
    ...(nothing
      ? { note: 'nothing open' }
      : left
        ? { note: 'The broker has not confirmed every leg yet — the engine keeps closing until it does.' }
        : { closed_at: confirmedAt, note: `${closed} leg(s) closed at market.` }),
  });
  return { closed, left, nothingOpen: nothing };
}

// The one entry point the Telegram intake calls for a message that looks like a
// close. `isClose` false means "not a close message — carry on with the normal
// intake"; anything else has already been dealt with here.
export async function handleChannelClose(args: {
  svc: any;
  chatId: string;
  messageId: string;
  replyToMessageId: string | number | null;
  text: any;
  dry?: boolean;
}) {
  const { svc, chatId, messageId, replyToMessageId, text, dry } = args;
  const parsed = parseCloseMessage(text);
  if (!parsed) return { isClose: false };

  const key = EVENT_KEY.close(String(chatId || ''), String(messageId || ''));
  const seen = await readEvent(svc, key);
  // The same message, delivered again or edited: it closes nothing.
  if (seen) return { isClose: true, matched: true, duplicate: true, status: seen.status };

  await writeEvent(svc, key, {
    kind: 'channel_close',
    status: 'requested',
    chat_id: String(chatId || ''),
    telegram_message_id: String(messageId || ''),
    reply_to_message_id: replyToMessageId === null || replyToMessageId === undefined ? null : String(replyToMessageId),
    pips: parsed.pips,
    reason: CLOSE_REASON,
    at: new Date().toISOString(),
  });

  if (replyToMessageId === null || replyToMessageId === undefined || replyToMessageId === '') {
    await writeEvent(svc, key, { status: 'unmatched', note: 'close message not matched — it is not a reply.' });
    return { isClose: true, matched: false, reason: 'close message not matched' };
  }

  // The replied-to message is the whole resolution: the signal carries the chat
  // id and message id it arrived with.
  const wanted = `${chatId}:${replyToMessageId}`;
  let signals: any[] = [];
  try {
    signals = pageOf(await svc.entities.Signal.filter({ telegram_message_id: wanted }, { limit: 5 }));
  } catch {
    signals = [];
  }
  if (signals.length !== 1) {
    await writeEvent(svc, key, {
      status: 'unmatched',
      note: `close message not matched — that message answers ${signals.length} signal(s).`,
    });
    return { isClose: true, matched: false, reason: 'close message not matched' };
  }
  const signal = signals[0];

  let rows: any[] = [];
  try {
    rows = pageOf(await svc.entities.AutoExecOrder.filter({ signal_id: String(signal.id) }, { sort: '-created_date', limit: 5 }));
  } catch {
    rows = [];
  }
  const open = rows.filter((r) => openTicketsOf(r).length);
  const pending = rows.filter((r) => String(r.status) === 'pending');

  if (!open.length) {
    if (pending.length) {
      // The entry is mid-flight: the pass holding the lock closes it the moment
      // the broker answers, so a half-open pair is never left behind.
      await writeEvent(svc, key, {
        status: 'waiting_broker',
        signal_id: String(signal.id),
        order_id: pending[0].id,
        note: 'The entry orders are still being confirmed — the engine closes the pair as soon as they are.',
      });
      return { isClose: true, matched: true, deferred: true, needs_pass_after: true, signal_id: signal.id };
    }
    await writeEvent(svc, key, { status: 'nothing_open', signal_id: String(signal.id), note: 'nothing open' });
    return { isClose: true, matched: true, nothingOpen: true, signal_id: signal.id };
  }

  // The engine's own session, as the setting row holds it. This function never
  // opens or rebinds a session; without one on file the next pass closes it.
  let setting: any = null;
  try {
    setting = await readSetting(svc);
  } catch {
    setting = null;
  }
  const sessionId = String(setting?.session_id || '');
  if (!sessionId) {
    await writeEvent(svc, key, {
      status: 'waiting_broker',
      signal_id: String(signal.id),
      order_id: open[0].id,
      note: 'The engine session is not open — the next pass closes it.',
    });
    return { isClose: true, matched: true, deferred: true, needs_pass_after: true, signal_id: signal.id };
  }

  const res = await closeNow({
    svc,
    sessionId,
    key,
    signalId: String(signal.id),
    rows: open,
    messageId: String(messageId || ''),
    pips: parsed.pips,
    dry,
  });
  return {
    isClose: true,
    matched: true,
    closed: res.closed,
    left: res.left,
    ...(res.nothingOpen ? { nothingOpen: true } : {}),
    signal_id: signal.id,
  };
}

// A close that had to wait for the broker (or for a session) is finished here,
// inside a real pass, which already holds the run lock and has the positions.
export async function flushPendingCloses(args: { svc: any; sessionId: string; rows?: any[]; dry?: boolean }) {
  const { svc, sessionId, rows = [], dry = false } = args;
  let pending: any[] = [];
  try {
    pending = await readEvents(svc, { kind: 'channel_close', status: 'waiting_broker' }, 10);
  } catch {
    pending = [];
  }
  if (!pending.length) return { closed: 0, pending: 0 };

  let closed = 0;
  for (const ev of pending) {
    const row = rows.find((r) => String(r.id) === String(ev.order_id));
    if (!row) {
      await writeEvent(svc, ev.key, { status: 'nothing_open', note: 'nothing open' });
      continue;
    }
    // Still being sent: it waits for its own broker answer.
    if (String(row.status) === 'pending' && !openTicketsOf(row).length) continue;

    if (!openTicketsOf(row).length) {
      await writeEvent(svc, ev.key, { status: 'nothing_open', note: 'nothing open' });
      continue;
    }
    const res = await closeNow({
      svc,
      sessionId,
      key: ev.key,
      signalId: String(ev.signal_id || row.signal_id || ''),
      rows: [row],
      messageId: String(ev.telegram_message_id || ''),
      pips: ev.pips ?? null,
      dry,
    });
    closed += res.closed;
  }
  return { closed, pending: pending.length };
}