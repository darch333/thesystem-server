// ── Taking a waiting signal back out of the autocopy queue ───────────────────
//
// The engine and this control act on the SAME claim row, so exactly one of them
// can win:
//
//   • the engine enters a signal by turning its waiting row into a claim
//     (`status: pending`, then `sent`, with the claim key on the row);
//   • the unqueue turns that same waiting row into a terminal row
//     (`status: skipped`) and gives it the claim key, so the engine sees the
//     signal as already decided and never enters it.
//
// Both edits carry the row's status in the condition. Whichever lands second
// finds the row in a different state and does nothing — and both callers read
// the row back, so the answer they show is the state that really stuck.
//
// Once a leg has a ticket the row is never touched by this: the trade is open,
// and no control here may close, modify or interfere with an order, a position
// or the break-even handling.

export const UNQUEUE_REASON = 'Removed from the autocopy queue by the owner.';

const pageOf = (page: any): any[] => (Array.isArray(page) ? page : page?.items || []);

function claimKeyFor(signalId: string) {
  return `autoexec:signal:${signalId}`;
}

function waitingKeyFor(signalId: string) {
  return `autoexec:waiting:${signalId}`;
}

async function rowsFor(svc: any, signalId: string) {
  const page = await svc.entities.AutoExecOrder.filter(
    { signal_id: String(signalId) },
    { sort: '-created_date', limit: 10 },
  ).catch(() => null);
  return pageOf(page);
}

// A row that holds an order at the broker, or one a pass is mid-way through.
export function isOpenTrade(row: any): boolean {
  if (!row) return false;
  if (row.leg_a_ticket || row.leg_b_ticket) return true;
  return ['pending', 'sent'].includes(String(row.status || ''));
}

export function unqueueStateOf(row: any) {
  if (!row) return 'none';
  if (isOpenTrade(row)) return 'open';
  if (row.unqueued === true) return 'unqueued';
  if (String(row.status || '') === 'waiting') return 'waiting';
  // A settled outcome (failed, missed, skipped for another reason, dry run).
  return 'settled';
}

/**
 * Take a waiting signal out of the queue.
 * Returns { ok, state, error } — `state` is what the row really says afterwards.
 */
export async function unqueueSignal(svc: any, signalId: string, who: any) {
  const id = String(signalId || '');
  if (!id) return { ok: false, state: 'none', error: 'A signal is required.' };
  const rows = await rowsFor(svc, id);
  const waiting = rows.find((r) => String(r.status || '') === 'waiting' && !isOpenTrade(r));
  if (!waiting) {
    const open = rows.find(isOpenTrade);
    return {
      ok: false,
      state: open ? 'open' : 'none',
      error: open ? 'Already taken' : 'Nothing is queued for this signal.',
    };
  }

  const now = new Date().toISOString();
  // The condition carries the state it read: a row the engine has already
  // claimed no longer matches, so the fill wins.
  await svc.entities.AutoExecOrder.updateMany(
    { id: waiting.id, status: 'waiting' },
    {
      $set: {
        status: 'skipped',
        reason: UNQUEUE_REASON,
        signal_key: claimKeyFor(id),
        unqueued: true,
        unqueued_by: String(who?.id || ''),
        unqueued_at: now,
        processed_at: now,
      },
    },
  ).catch(() => null);

  // The truth is the row as it now stands, read back.
  const after = (await rowsFor(svc, id)).find((r) => r.id === waiting.id) || null;
  if (!after) return { ok: false, state: 'none', error: 'That signal is no longer queued.' };
  if (isOpenTrade(after) || String(after.status || '') !== 'skipped') {
    return { ok: false, state: 'open', error: 'Already taken' };
  }
  return { ok: true, state: 'unqueued', row: after };
}

/**
 * Put it back in the queue. Only ever from an unqueued row that holds no order;
 * the engine then treats it as waiting again under its own normal rules (entry
 * zone, signal age), which this control does not change.
 */
export async function requeueSignal(svc: any, signalId: string, who: any) {
  const id = String(signalId || '');
  if (!id) return { ok: false, state: 'none', error: 'A signal is required.' };
  const rows = await rowsFor(svc, id);
  const row = rows.find((r) => r.unqueued === true && !isOpenTrade(r));
  if (!row) return { ok: false, state: 'none', error: 'Nothing to put back in the queue.' };

  await svc.entities.AutoExecOrder.updateMany(
    { id: row.id, status: 'skipped' },
    {
      $set: {
        status: 'waiting',
        signal_key: waitingKeyFor(id),
        reason: 'Waiting for price to reach the entry zone.',
        unqueued: false,
        unqueued_by: String(who?.id || ''),
        unqueued_at: new Date().toISOString(),
      },
    },
  ).catch(() => null);

  const after = (await rowsFor(svc, id)).find((r) => r.id === row.id) || null;
  if (!after || String(after.status || '') !== 'waiting') {
    return { ok: false, state: 'open', error: 'Already taken' };
  }
  return { ok: true, state: 'waiting', row: after };
}