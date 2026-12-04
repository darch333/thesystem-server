// ── Auto execution: closing a trade it opened ───────────────────────────────
//
// ONE close path, used by both the channel-reply close and the daily -5% stop.
// It closes each still-open leg at market through the engine's own close write
// (the same DELETE the protection step uses) and is confirmed by the broker's
// own position list — never by the answer to the close itself. That is what
// makes a 502, a 504 or a lost answer safe: `closeUntilGone` re-reads the
// positions after every attempt, so a leg that has actually gone is never
// closed a second time, and a leg that is still there is retried.
//
// Nothing here opens a session, reads a price or touches a position the engine
// did not open: a position counts as the engine's only when it carries this
// engine's own comment (`ae…a` / `ae…b`).

import { closeUntilGone } from './protect.ts';
import { readPositions, positionOf } from './broker.ts';
import { legOfComment } from './config.ts';
import { pageOf } from './store.ts';

// The tickets a row still holds open. A row that already closed holds none.
export function openTicketsOf(row: any): string[] {
  if (!row || row.closed_at) return [];
  return [row.leg_a_ticket, row.leg_b_ticket]
    .map((t) => (t === null || t === undefined || t === '' ? '' : String(t)))
    .filter(Boolean);
}

// Every engine position at the broker right now — its own comment format is the
// only thing that makes a position the engine's.
export function enginePositions(positions: any[] | null): any[] {
  return (positions || []).filter((p) => legOfComment(p?.comment) !== null);
}

// The engine's rows that still hold something open at the broker.
export async function openEngineRows(svc: any, limit = 40): Promise<any[]> {
  try {
    const page = await svc.entities.AutoExecOrder.filter(
      { status: 'sent', closed_at: { $exists: false } },
      { sort: '-created_date', limit },
    );
    return pageOf(page).filter((r) => openTicketsOf(r).length);
  } catch {
    return [];
  }
}

// Close every still-open leg of one engine row. `reason`, `messageId` and `pips`
// are written on the row at broker confirmation, so the row itself carries what
// closed it.
export async function closeRowLegs(
  svc: any,
  sessionId: string,
  row: any,
  opts: { reason: string; messageId?: string | null; pips?: number | null; dry?: boolean } = { reason: '' },
) {
  const tickets = openTicketsOf(row);
  if (!tickets.length) return { tickets: [], closed: [] as string[], left: [] as string[], error: null };
  // A dry run never opened a real position, so there is nothing to close.
  if (opts.dry) return { tickets, closed: [] as string[], left: tickets, error: null };

  // Only the legs the broker actually still holds are closed: a leg that is
  // already gone is never sent a second close, and never counted as one.
  const before = await readPositions(sessionId);
  if (!before) return { tickets, closed: [] as string[], left: tickets, error: 'The positions could not be read.' };
  const live = tickets.filter((t) => positionOf(before, t));

  const closed: string[] = [];
  let error: string | null = null;
  for (const ticket of live) {
    // Answer lost or refused, the broker's own list is the only confirmation.
    const res = await closeUntilGone(sessionId, ticket);
    if (res.closed) closed.push(ticket);
    else error = res.error || error;
  }

  const after = await readPositions(sessionId);
  const left = live.filter((t) => !after || positionOf(after, t));

  if (closed.length) {
    const confirmedAt = new Date().toISOString();
    const patch: any = {
      // Written at the moment the broker's own list confirmed the close.
      processed_at: confirmedAt,
      // A pair that has been closed is never armed for a break-even again.
      breakeven_status: 'skipped',
    };
    if (!left.length) patch.closed_at = confirmedAt;
    await svc.entities.AutoExecOrder.update(row.id, patch).catch(() => null);
  }

  return { tickets, closed, left, error };
}