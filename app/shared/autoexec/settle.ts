// ── Auto execution: a waiting row whose signal is gone is settled ────────────
//
// A waiting row is written while a signal waits for its zone. If the desk then
// finishes that signal — a target hit, a stop, cancelled, expired, archived on
// the next board day, or the record deleted — nothing used to close the row: it
// sat "waiting" for ever, told the panel a signal was still being watched, and
// kept the price stream subscribed to its instrument.
//
// This settles exactly those rows and only those. A signal that is still live is
// never touched here, so no entry decision is made, changed or repeated: the
// signal was already un-enterable and this only writes down the outcome it was
// going to have. One row stays one row.
//
// The reason is worded the way the pass itself words it, so the panel reads the
// same whichever path closed the signal.

import { alertOwner } from './alerts.ts';
import { signalKeyOf } from './decide.ts';
import { channelLabel } from './store.ts';

const pageOf = (page: any): any[] => (Array.isArray(page) ? page : page?.items || []);

export const WAITING_STATUS = 'waiting';

export interface SettledWaiting {
  signal: string;
  pair: string;
  reason: string;
}

/**
 * Every waiting row whose signal is no longer live becomes its one final
 * outcome. `rows` is the ledger the pass already holds (no extra read); with
 * `readAll` the waiting set is read directly, so a row older than the ledger's
 * own window is settled too.
 */
export async function settleDeadWaiting(
  svc: any,
  opts: { rows?: any[]; readAll?: boolean } = {},
): Promise<SettledWaiting[]> {
  let waiting: any[] = (opts.rows || []).filter((r) => String(r?.status) === WAITING_STATUS);
  if (opts.readAll || opts.rows === undefined) {
    const page = await svc.entities.AutoExecOrder
      .filter({ status: WAITING_STATUS }, { sort: '-created_date', limit: 50 })
      .catch(() => null);
    waiting = pageOf(page);
  }
  if (!waiting.length) return [];

  const ids = [...new Set(waiting.map((r) => String(r.signal_id || '')).filter(Boolean))];
  const page = ids.length
    ? await svc.entities.Signal.filter({ id: { $in: ids } }, { limit: 60 }).catch(() => null)
    : null;
  const byId = new Map(pageOf(page).map((s: any) => [String(s.id), s]));

  const settled: SettledWaiting[] = [];
  for (const row of waiting) {
    const id = String(row.signal_id || '');
    if (!id) continue;
    const signal = byId.get(id);
    const status = String(signal?.status || '');
    const gone = signal?.archived === true;
    if (signal && status === 'active' && !gone) continue; // still live: the pass decides

    const why = !signal
      ? 'the signal was removed from the desk'
      : gone
        ? 'the signal was archived with an older board day'
        : `the signal is no longer live (${status || 'unknown'})`;
    const reason = `Closed with no entry — ${why}. Nothing was placed for it.`;
    const pair = String(row.pair || signal?.pair || '').toUpperCase();
    const channel = await channelLabel(svc, signal?.channel);

    await svc.entities.AutoExecOrder
      .update(row.id, {
        status: 'missed',
        signal_key: signalKeyOf(id),
        reason,
        processed_at: new Date().toISOString(),
      })
      .catch(() => {});

    await alertOwner(svc, {
      type: 'missed',
      eventId: `${id}:outcome`,
      orderId: row.id,
      instrument: pair,
      title: `${pair} — closed with no entry`,
      body: channel ? `${reason} · channel ${channel}` : reason,
    });

    settled.push({ signal: id, pair, reason });
  }
  return settled;
}