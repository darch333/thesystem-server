// ── Interactive desk: keep every channel message, read what it means ────────
//
// Called by the Telegram webhook for each channel / group post. It stores ONE
// DeskMessage per post (keyed chat:message, so a repeat delivery is ignored),
// with what the words ask for (classify.ts) and the signal it belongs to.
//
// Linking, in order:
//   reply   the post answers a signal's own message          -> exact
//   recent  no reply, but a signal from the same chat+topic in the last 18 h
//           that is not closed or archived                   -> a best guess
// A post that links to nothing is still stored (it can be shown as chatter).
// This file only stores and links. It never touches a trade.

import { classifyDeskMessage } from './classify.ts';

const rowsOf = (page: any): any[] => (Array.isArray(page) ? page : page?.items || []);
const RECENT_MS = 18 * 3600 * 1000;

export async function recordDeskMessage(
  svc: any,
  post: { chatId: string; messageId: string; threadId?: any; replyToMessageId?: any; text: string; isSignal?: boolean; at?: number },
) {
  const text = String(post.text || '').trim();
  if (!text || !post.chatId || !post.messageId) return { stored: false, reason: 'empty' };
  const key = `${post.chatId}:${post.messageId}`;
  const have = rowsOf(await svc.entities.DeskMessage.filter({ key }, { limit: 1 }).catch(() => null));
  if (have.length) return { stored: false, reason: 'duplicate' };

  const read = classifyDeskMessage(text);
  const thread = post.threadId != null && post.threadId !== '' ? String(post.threadId) : '';
  let signal: any = null;
  let link = '';
  if (post.replyToMessageId != null && post.replyToMessageId !== '') {
    const hit = rowsOf(await svc.entities.Signal.filter({ telegram_message_id: `${post.chatId}:${post.replyToMessageId}` }, { limit: 2 }).catch(() => null));
    if (hit.length === 1) { signal = hit[0]; link = 'reply'; }
  }
  if (!signal && !post.isSignal) {
    const recent = rowsOf(await svc.entities.Signal.filter({ origin_chat_id: post.chatId }, { sort: '-created_date', limit: 6 }).catch(() => null));
    const now = post.at || Date.now();
    signal = recent.find((s: any) =>
      (!thread || String(s.origin_thread_id || '') === thread || !s.origin_thread_id) &&
      !s.archived && !/^(closed|stopped|expired|cancel)/i.test(String(s.status || '')) &&
      now - Date.parse(s.created_date || '') < RECENT_MS) || null;
    if (signal) link = 'recent';
  }

  await svc.entities.DeskMessage.create({
    key,
    chat_id: post.chatId,
    thread_id: thread,
    message_id: post.messageId,
    reply_to_message_id: post.replyToMessageId != null ? String(post.replyToMessageId) : '',
    text: text.slice(0, 1500),
    kinds: read.kinds,
    tps: read.tps,
    price: read.price,
    pips: read.pips,
    conditional: read.conditional,
    signal_id: signal ? String(signal.id) : '',
    link,
    pair: signal ? String(signal.broker_symbol || signal.pair || '') : '',
    direction: signal ? String(signal.direction || '').toLowerCase() : '',
    is_signal: !!post.isSignal,
    posted_at: new Date(post.at || Date.now()).toISOString(),
  });
  // Tell the members who took this trade (never blocks the save, never touches a trade).
  let alerted: any = null;
  if (!post.isSignal && signal) {
    try {
      const { notifyDeskUpdate } = await import('../push/events.ts');
      const { loadDeskNames, deskInfo } = await import('./names.ts');
      const d = deskInfo(await loadDeskNames(svc), signal.origin_chat_id || post.chatId, signal.origin_thread_id);
      alerted = await notifyDeskUpdate(svc, {
        trader: d.name,
        signalId: String(signal.id),
        messageKey: key,
        instrument: signal.broker_symbol || signal.pair,
        direction: signal.direction,
        kinds: read.kinds, tps: read.tps, price: read.price, pips: read.pips, conditional: read.conditional,
        at: post.at || Date.now(),
      });
    } catch { /* an alert that could not go never loses the message */ }
  }
  return { stored: true, kinds: read.kinds, link, alerted };
}
