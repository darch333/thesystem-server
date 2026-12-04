// ── Every client's deposits and withdrawals, read back to their first entry ──
//
// The Withdrawals tab answers from the permanent store, never from the broker.
// This module is what fills that store completely, on a schedule, for every
// client — including the ones whose session was dead for weeks and answers today.
//
// Rules it keeps:
//   • READ ONLY through the client's STORED session, at background priority. It
//     never opens, rebinds, resets or closes a session, and never places a trade.
//   • The page it reads carries the client's closed positions too, so the same
//     page is handed to the positions store as well: the history pass does not
//     have to read that account again for the same span.
//   • One record per broker entry, keyed by client + the broker's entry id. A run
//     repeated stores nothing twice, and a stored entry is never overwritten with
//     a lower figure from a partial or failed read.
//   • A client the broker will not answer is retried with a growing backoff, for
//     as long as it takes — never silently dropped.
//
// Per-client status lives in IbCapitalState: complete (with the date it reaches
// back to), partial (with its cursor), waiting (with the last attempt) or none.

import { storeCapital, plainReason } from './capital.ts';
import { readBrokerTrades, storePositions, recomputeState } from './history.ts';
import { sessionsFor } from './results.ts';
import { OWNER_USER_ID } from '../access/owner.ts';
import { read } from '../db/read.ts';

const str = (v: any) => (v === null || v === undefined ? '' : String(v));
const rowsOf = (p: any): any[] => (Array.isArray(p) ? p : p?.items || []);
const r2 = (v: number) => Math.round(v * 100) / 100;

// How many older pages one run may take for one client. A run that reaches the
// beginning marks the client complete; anything left is carried on its cursor.
export const PAGES_PER_RUN = 6;
// A complete client is re-read for new cash entries every six hours.
export const REFRESH_MS = 6 * 60 * 60 * 1000;
// The retry ladder in minutes, by consecutive failed attempt.
const BACKOFF_MIN = [2, 5, 10, 20, 40, 60];
export const CONCURRENCY = 3;

export function backoffMs(attempts: any): number {
  const n = Math.max(1, Math.floor(Number(attempts) || 1));
  return BACKOFF_MIN[Math.min(n, BACKOFF_MIN.length) - 1] * 60_000;
}

// ── Who needs reading next ──────────────────────────────────────────────────
// Never read first, then the ones whose retry is due, then the partial reads that
// still have older pages to fetch, then the complete clients whose refresh is due.
// Oldest attempt first inside each group, so nobody is left at the back forever.
export function planCapitalQueue(clients: any[], states: Record<string, any>, now = Date.now()) {
  const out: { client: any; state: any; why: string }[] = [];
  for (const c of clients || []) {
    const uid = str(c?.user_id);
    if (!uid) continue;
    const st = states?.[uid] || null;
    if (!st) {
      out.push({ client: c, state: null, why: 'never' });
      continue;
    }
    if (st.status === 'complete' || st.complete === true) {
      const ok = Date.parse(str(st.last_ok_at)) || 0;
      if (now - ok > REFRESH_MS) out.push({ client: c, state: st, why: 'refresh' });
      continue;
    }
    if (st.status === 'partial') {
      out.push({ client: c, state: st, why: 'continue' });
      continue;
    }
    const tried = Date.parse(str(st.last_try_at)) || 0;
    if (now - tried > backoffMs(st.attempts)) out.push({ client: c, state: st, why: 'retry' });
  }
  const rank: Record<string, number> = { never: 0, retry: 1, continue: 2, refresh: 3 };
  return out.sort(
    (a, b) =>
      (rank[a.why] - rank[b.why]) ||
      (Date.parse(str(a.state?.last_try_at)) || 0) - (Date.parse(str(b.state?.last_try_at)) || 0),
  );
}

// One read per 400 clients, never one per client.
export async function readCapitalStates(svc: any, userIds: string[]) {
  const ids = [...new Set((userIds || []).map(str).filter(Boolean))];
  const out: Record<string, any> = {};
  if (!ids.length) return out;
  for (let i = 0; i < ids.length; i += 400) {
    const part = ids.slice(i, i + 400);
    const page: any = await read(
      () => svc.entities.IbCapitalState.filter({ user_id: { $in: part } }, { limit: 500 }),
      { label: 'The stored cash history states' },
    );
    for (const row of rowsOf(page)) if (row?.user_id) out[str(row.user_id)] = row;
  }
  return out;
}

export async function writeCapitalState(svc: any, state: any, patch: any) {
  const body = { ...patch, stored_at: undefined };
  delete (body as any).stored_at;
  if (state?.id) {
    await svc.entities.IbCapitalState.update(String(state.id), body).catch(() => null);
    return { ...state, ...body };
  }
  const created = await svc.entities.IbCapitalState.create({ ...body, user_id: str(body.user_id) }).catch(() => null);
  return created || body;
}

// ── Every real client on the board ──────────────────────────────────────────
// The owner's own account is not one of their clients, and a member with no group
// has no account to read through yet.
export async function boardClients(svc: any) {
  const [groupPage, userPage] = await Promise.all([
    svc.entities.Group.filter({}, { limit: 500 }).catch(() => ({ items: [] })),
    svc.entities.User.filter({}, { limit: 1000 }).catch(() => ({ items: [] })),
  ]);
  const groupById: Record<string, any> = {};
  for (const g of rowsOf(groupPage)) groupById[str(g.id)] = g;
  const out: any[] = [];
  for (const u of rowsOf(userPage)) {
    const uid = str(u.id);
    const gid = str(u.group_id);
    if (!uid || uid === OWNER_USER_ID || !groupById[gid]) continue;
    out.push({
      user_id: uid,
      name: u.full_name || u.email || 'Client',
      group_id: gid,
      group_name: groupById[gid]?.name || null,
      mt5_login: str(u.mt5_login) || null,
    });
  }
  return out;
}

// ── One pass ────────────────────────────────────────────────────────────────
// `deps` exists so the pass can be run against a simulated broker: the reader and
// the session lookup are the only two things it ever borrows from outside.
export async function runCapitalPass(
  svc: any,
  clients: any[],
  limit: number,
  deps: { readPage?: any; sessions?: any; withPositions?: boolean; states?: any; now?: number } = {},
) {
  const readPage = deps.readPage || readBrokerTrades;
  const withPositions = deps.withPositions !== false;
  const now = deps.now || Date.now();
  const states = deps.states || (await readCapitalStates(svc, (clients || []).map((c) => str(c.user_id))));
  const queue = planCapitalQueue(clients, states, now).slice(0, Math.max(1, Math.floor(limit) || 1));
  if (!queue.length) return { processed: [], complete: 0, partial: 0, waiting: 0, skipped: 'nothing_to_do' };

  const sessions = deps.sessions || (await sessionsFor(svc, queue.map((q) => str(q.client.user_id))));
  const processed: any[] = [];

  for (let i = 0; i < queue.length; i += CONCURRENCY) {
    const chunk = queue.slice(i, i + CONCURRENCY);
    const settled = await Promise.all(
      chunk.map(async ({ client, state }) => {
        const uid = str(client.user_id);
        const session = sessions?.[uid] || {};
        const at = new Date().toISOString();
        const base = { user_id: uid, name: client.name, group_name: client.group_name || null };

        if (!session?.sessionId) {
          await writeCapitalState(svc, state, {
            user_id: uid,
            status: state?.entries ? 'partial' : 'waiting',
            complete: false,
            source: state?.source || 'none',
            attempts: (Number(state?.attempts) || 0) + 1,
            last_try_at: at,
            last_error: 'No account connected yet.',
            cursor: state?.cursor || null,
            entries: Number(state?.entries) || 0,
            withdrawn: Number(state?.withdrawn) || 0,
            deposited: Number(state?.deposited) || 0,
            earliest_moved_at: state?.earliest_moved_at || null,
            latest_moved_at: state?.latest_moved_at || null,
            group_id: client.group_id || null,
          });
          return { ...base, outcome: 'no_account', entries: Number(state?.entries) || 0, reason: 'No account connected yet.' };
        }

        let cursor: string | null = str(state?.cursor) || null;
        let entries = Number(state?.entries) || 0;
        let withdrawn = Number(state?.withdrawn) || 0;
        let deposited = Number(state?.deposited) || 0;
        let earliest = state?.earliest_moved_at || null;
        let latest = state?.latest_moved_at || null;
        let added = 0;

        try {
          for (let page = 0; page < PAGES_PER_RUN; page += 1) {
            const got = await readPage(session.sessionId, cursor);
            // The same page fills the cash store and the positions store.
            const stored = await storeCapital(svc, uid, (got as any).raw || [], {
              groupId: client.group_id,
              login: client.mt5_login || session.account?.mt5_login,
              currency: session.currency,
            });
            if (stored.added) {
              added += stored.added;
              entries += stored.added;
              withdrawn = r2(withdrawn + (stored.withdrawn || 0));
              deposited = r2(deposited + (stored.deposited || 0));
              if (stored.earliest && (!earliest || stored.earliest < earliest)) earliest = stored.earliest;
              const pageLatest = ((got as any).raw || [])
                .map((d: any) => (d?.time ? new Date(Number(d.time) * 1000).toISOString() : null))
                .filter(Boolean)
                .sort()
                .pop();
              if (pageLatest && (!latest || pageLatest > latest)) latest = pageLatest;
            }
            if (withPositions && Array.isArray((got as any).trades) && (got as any).trades.length) {
              await storePositions(svc, uid, (got as any).trades, {
                groupId: client.group_id,
                source: 'broker',
                currency: session.currency,
              }).catch(() => null);
            }
            cursor = (got as any).next || null;
            // Only the cursor decides whether older entries remain: a page that
            // happens to carry no closed trades still holds cash entries.
            if (!cursor) break;
          }

          const complete = !cursor;
          if (withPositions) {
            // The positions stored above are settled into the client's history
            // state here, so the history pass does not read this account again.
            await recomputeState(svc, uid, {
              status: complete ? 'complete' : 'partial',
              complete,
              source: 'broker',
              ok: true,
              error: null,
              cursor: cursor || null,
            }).catch(() => null);
          }
          await writeCapitalState(svc, state, {
            user_id: uid,
            status: complete ? 'complete' : 'partial',
            complete,
            source: 'broker',
            entries,
            withdrawn,
            deposited,
            earliest_moved_at: earliest,
            latest_moved_at: latest,
            cursor: cursor || null,
            attempts: 0,
            last_try_at: at,
            last_ok_at: at,
            last_error: null,
            login: str(client.mt5_login || session.account?.mt5_login) || null,
            group_id: client.group_id || null,
          });
          return {
            ...base,
            outcome: complete ? 'complete' : 'partial',
            added,
            entries,
            earliest: earliest || null,
            reason: null,
          };
        } catch (error: any) {
          const reason = plainReason(error);
          // Nothing stored is touched: the cursor stays where the last good page
          // left it, and the running totals keep every entry already held.
          await writeCapitalState(svc, state, {
            user_id: uid,
            status: entries ? 'partial' : 'waiting',
            complete: false,
            source: state?.source || 'none',
            entries,
            withdrawn,
            deposited,
            earliest_moved_at: earliest,
            latest_moved_at: latest,
            cursor: cursor || null,
            attempts: (Number(state?.attempts) || 0) + 1,
            last_try_at: at,
            last_error: reason,
            group_id: client.group_id || null,
          });
          return { ...base, outcome: 'waiting', added, entries, reason };
        }
      }),
    );
    processed.push(...settled);
  }

  return {
    processed,
    complete: processed.filter((p) => p.outcome === 'complete').length,
    partial: processed.filter((p) => p.outcome === 'partial').length,
    waiting: processed.filter((p) => p.outcome === 'waiting' || p.outcome === 'no_account').length,
  };
}

// The counts the Withdrawals tab shows at the top, from the stored states alone.
export function capitalStatusCounts(states: Record<string, any>, ids: string[]) {
  const out = { complete: 0, partial: 0, waiting: 0, none: 0 };
  for (const id of ids) {
    const st = states?.[str(id)];
    if (!st) out.none += 1;
    else if (st.status === 'complete' || st.complete === true) out.complete += 1;
    else if (st.status === 'partial') out.partial += 1;
    else out.waiting += 1;
  }
  return out;
}