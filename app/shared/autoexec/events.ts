// ── Auto execution: its own small event rows ────────────────────────────────
//
// ONE entity, two jobs, both of which have to survive a restart:
//
//   • the close of an engine trade asked for by a channel reply — keyed by chat
//     id + message id, so the same message (or an edit of it, which Telegram
//     delivers again) can never close a pair twice;
//   • the daily-loss halt — one row keyed halt:current, holding the Irish day it
//     applies to, so a redeploy does not forget it.
//
// Nothing here reads prices, opens sessions or decides a trade.

import { pageOf } from './store.ts';

export const EVENT_KEY = {
  // chat id first: Telegram numbers messages per chat, never globally.
  close: (chatId: string, messageId: string) => `close:${chatId}:${messageId}`,
  // Exactly one halt row ever stands for the day in force.
  halt: 'halt:current',
};

export async function readEvent(svc: any, key: string) {
  try {
    const page = await svc.entities.AutoExecEvent.filter({ key }, { sort: '-created_date', limit: 1 });
    return pageOf(page)[0] || null;
  } catch {
    return null;
  }
}

// Upsert on the key: the first row wins, later writes update it in place.
export async function writeEvent(svc: any, key: string, patch: any) {
  const row = await readEvent(svc, key);
  if (row?.id) {
    await svc.entities.AutoExecEvent.update(row.id, patch).catch(() => null);
    return { ...row, ...patch };
  }
  try {
    return await svc.entities.AutoExecEvent.create({ key, ...patch });
  } catch {
    return null;
  }
}

export async function readEvents(svc: any, query: any, limit = 20) {
  try {
    const page = await svc.entities.AutoExecEvent.filter(query, { sort: '-created_date', limit });
    return pageOf(page);
  } catch {
    return [];
  }
}