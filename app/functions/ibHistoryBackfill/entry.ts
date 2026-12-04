import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { isOwnerId, OWNER_USER_ID } from '../../shared/access/owner.ts';
import { resolveIbNetwork } from '../../shared/ib/network.ts';
import { claimJobUnits, stoodDown } from '../../shared/db/background.ts';
import { sessionsFor } from '../../shared/ib/results.ts';
import { buildMemberTradeBook } from '../../shared/trades/memberStats.ts';
import {
  readBrokerTrades,
  storePositions,
  recomputeState,
  readStates,
  stateFromPositions,
  snapshotTrades,
  positionsFromTrades,
  positionKeyOf,
  writeState,
} from '../../shared/ib/history.ts';
import { storeCapital } from '../../shared/ib/capital.ts';
import { sessionForRead, forgetSession, resetCounts, snapshotCounts, healDuplicateIds, reasonForStatus } from '../../shared/ib/readSession.ts';

// ── Every client's closed positions, stored back to their first trade ────────
//
// Two ways in, both read-only and neither able to place an order or touch a
// session:
//
//   { action: 'seed' }  the copy this app already holds (FxHistoryCache) is
//                       written into the permanent store in one pass, so no
//                       client reads as zero just because the broker is down.
//   { action: 'run' }   each client's own stored session is read for their real
//                       history; anything new is appended. A session that does
//                       not answer is marked "waiting" and retried on the next
//                       scheduled pass — never silently given up on.
//
// Work is spread: a run touches a handful of clients, oldest-waiting first, and
// a client already complete is only re-read on a slow rotation. Nothing is ever
// deleted, and a stored figure is never replaced by a thinner one.

const RETRY_MS = 10 * 60 * 1000; // a client the broker refused is retried after 10 minutes
const REFRESH_MS = 30 * 60 * 1000; // a complete client is re-read for new trades every 30 minutes
const PAGES_PER_CLIENT = 3; // how far back one run may page on one account
const CONCURRENCY = 3;

const str = (v: any) => (v === null || v === undefined ? '' : String(v));
const rowsOf = (p: any): any[] => (Array.isArray(p) ? p : p?.items || []);

// A reason a person can read, never a broker code on its own.
function plainReason(error: any) {
  // One mapping, shared with the read's own session resolver.
  return reasonForStatus(Number(error?.status) || 0);
}

// Every real client on the board: a member with a group, excluding the owner's
// own admin account (which is not their own client).
async function allClients(svc: any) {
  const [groupPage, userPage] = await Promise.all([
    svc.entities.Group.filter({}, { limit: 500 }).catch(() => ({ items: [] })),
    svc.entities.User.filter({}, { limit: 1000 }).catch(() => ({ items: [] })),
  ]);
  const groups = rowsOf(groupPage);
  const groupById: Record<string, any> = {};
  for (const g of groups) groupById[str(g.id)] = g;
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
    });
  }
  return out;
}

// ── Seed from the copy the app already holds ────────────────────────────────
// One pass, one write per 400 rows. A client's stored rows always win over the
// snapshot's copy, so re-seeding can never lower a stored figure.
async function seed(svc: any, clients: any[], only?: string[]) {
  const history: any[] = [];
  const positions: any[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 12; page += 1) {
    const batch: any = await svc.entities.FxHistoryCache
      .filter({}, { limit: 500, cursor })
      .catch(() => null);
    const rows = rowsOf(batch);
    history.push(...rows);
    cursor = batch?.next_cursor || undefined;
    if (!cursor || !rows.length) break;
  }
  cursor = undefined;
  for (let page = 0; page < 24; page += 1) {
    const batch: any = await svc.entities.IbPosition
      .filter({}, { limit: 500, cursor })
      .catch(() => null);
    const rows = rowsOf(batch);
    positions.push(...rows);
    cursor = batch?.next_cursor || undefined;
    if (!cursor || !rows.length) break;
  }
  const wanted = only && only.length ? new Set(only.map(String)) : null;

  const stored: Record<string, any[]> = {};
  for (const p of positions) (stored[str(p.user_id)] ||= []).push(p);
  const historyByOwner: Record<string, any[]> = {};
  for (const h of history) {
    const uid = str(h?.owner_user_id);
    if (!uid) continue;
    (historyByOwner[uid] ||= []).push(h);
  }

  const toWrite: any[] = [];
  const states: any[] = [];
  const now = new Date().toISOString();
  let seeded = 0;

  for (const client of clients) {
    const uid = str(client.user_id);
    if (wanted && !wanted.has(uid)) continue;
    const kept = stored[uid] || [];
    const keptKeys = new Set(kept.map((p) => str(p.position_key)));
    const book = buildMemberTradeBook({ history: historyByOwner[uid] || [] });
    const trades = positionsFromTrades(book?.closed || []);

    for (const t of trades) {
      const key = positionKeyOf(uid, t);
      if (keptKeys.has(key)) continue;
      if (Number(t?.profit) == null) continue;
      keptKeys.add(key);
      toWrite.push({
        user_id: uid,
        position_key: key,
        ticket: t?.ticket != null ? str(t.ticket) : null,
        position_id: t?.position_id != null ? str(t.position_id) : null,
        symbol: str(t?.symbol),
        direction: t?.direction || null,
        volume: Number(t?.volume) || null,
        entry_price: Number(t?.entry_price) || null,
        exit_price: Number(t?.exit_price) || null,
        profit: Number(t.profit),
        pips: Number.isFinite(Number(t?.pips)) ? Number(t.pips) : null,
        opened_at: t?.opened_at || null,
        closed_at: t?.closed_at || null,
        currency: t?.currency || null,
        group_id: client.group_id ? str(client.group_id) : null,
        source: 'snapshot',
        stored_at: now,
      });
    }

    const all = [...kept, ...toWrite.filter((w) => w.user_id === uid)];
    if (!all.length) continue;
    seeded += 1;
    const computed = stateFromPositions(all);
    states.push({
      user_id: uid,
      status: 'waiting',
      complete: false,
      source: 'snapshot',
      positions: computed.positions,
      profit_all: computed.profit_all,
      days: computed.days,
      earliest_closed_at: computed.earliest_closed_at,
      latest_closed_at: computed.latest_closed_at,
      attempts: 0,
      last_try_at: now,
      last_error: 'Broker not answering — showing the copy of their history this app already held.',
    });
  }

  for (let i = 0; i < toWrite.length; i += 400) {
    await svc.entities.IbPosition.bulkCreate(toWrite.slice(i, i + 400)).catch(() => null);
  }
  for (const row of states) await writeState(svc, row);

  return {
    seeded_clients: seeded,
    positions_added: toWrite.length,
    positions_kept: positions.length,
    clients_scanned: clients.length,
  };
}

// ── One pass over the clients that need work ────────────────────────────────
async function run(
  base44: any,
  svc: any,
  clients: any[],
  limit: number,
  opts: { force?: boolean; spacingMs?: number; engineSessionId?: string; engineOpen?: number } = {},
) {
  const ids = clients.map((c) => str(c.user_id));
  const states = await readStates(svc, ids);
  const now = Date.now();

  const queue = clients
    .map((c) => ({ client: c, state: states[str(c.user_id)] || null }))
    .filter(({ state }) => {
      if (opts.force) return true; // one named pass over exactly these accounts
      if (!state) return true; // never stored — always worth a try
      if (state.status === 'complete') {
        const lastOk = Date.parse(str(state.last_ok_at)) || 0;
        return now - lastOk > REFRESH_MS;
      }
      const lastTry = Date.parse(str(state.last_try_at)) || 0;
      return now - lastTry > RETRY_MS;
    })
    .sort((a, b) => {
      const at = Date.parse(str(a.state?.last_try_at)) || 0;
      const bt = Date.parse(str(b.state?.last_try_at)) || 0;
      if (!a.state && b.state) return -1;
      if (a.state && !b.state) return 1;
      return at - bt;
    })
    .slice(0, limit);

  if (!queue.length) return { processed: [], waiting: 0, note: 'Every client is stored and up to date.' };

  const sessions = await sessionsFor(svc, queue.map((q) => str(q.client.user_id)));
  const processed: any[] = [];

  // A spaced pass reads ONE account at a time and releases it before the next
  // opens, so it stays inside the seat and read limits. The scheduled pass keeps
  // its small concurrency.
  const conc = opts.spacingMs ? 1 : CONCURRENCY;
  for (let i = 0; i < queue.length; i += conc) {
    const chunk = queue.slice(i, i + conc);
    const settled = await Promise.all(
      chunk.map(async ({ client, state }) => {
        const uid = str(client.user_id);
        const session = sessions[uid] || {};
        const base = {
          user_id: uid,
          name: client.name,
          group_name: client.group_name || null,
        };

        // The auto-execution engine's account has its own session. Nothing in
        // this file may read it, ever.
        if (opts.engineSessionId && str(session?.sessionId) === str(opts.engineSessionId)) {
          return { ...base, outcome: 'skipped_engine' };
        }

        if (!session?.sessionId && !(session?.ids || []).length) {
          const after = await recomputeState(svc, uid, {
            status: state?.positions ? 'partial' : 'none',
            source: state?.source || null,
            error: 'No account connected yet.',
          });
          return { ...base, outcome: 'no_account', ...after };
        }

        let cursor = state?.cursor ? str(state.cursor) : null;
        let added = 0;
        try {
          for (let page = 0; page < PAGES_PER_CLIENT; page += 1) {
            // Resolved BEFORE each read: a stored id that has gone stale is
            // renewed, or the login's other live id adopted, instead of this read
            // failing with 404. Nothing is ever closed, and a 422, 429, 502, 504
            // or timeout renews nothing — the pass simply retries later.
            const usable = await sessionForRead(base44, svc, {
              userId: uid,
              session,
              engineSessionId: opts.engineSessionId,
              engineOpen: opts.engineOpen,
            });
            if (!usable.ok) {
              throw Object.assign(new Error(usable.error || 'The account is temporarily unavailable.'), {
                status: usable.status || 0,
                retryLater: true,
              });
            }
            let read;
            try {
              read = await readBrokerTrades(usable.sessionId, cursor);
            } catch (error: any) {
              // The id answered 404 mid-walk: renew once and read that same page
              // again. Any other status is the relay's answer, not a dead session.
              if (Number(error?.status) !== 404) throw error;
              forgetSession(uid);
              const again = await sessionForRead(base44, svc, {
                userId: uid,
                session,
                engineSessionId: opts.engineSessionId,
                engineOpen: opts.engineOpen,
                force: true,
              });
              if (!again.ok) {
                throw Object.assign(new Error(again.error || 'The account is temporarily unavailable.'), {
                  status: again.status || 0,
                  retryLater: true,
                });
              }
              read = await readBrokerTrades(again.sessionId, cursor);
            }
            const stored = await storePositions(svc, uid, read.trades, {
              groupId: client.group_id,
              source: 'broker',
              currency: session.currency,
            });
            added += stored.added;
            // The SAME read carries the deposits and withdrawals: they are stored
            // here too, keyed per entry, so the Withdrawals tab costs no extra
            // broker call and never saves an entry twice.
            await storeCapital(svc, uid, (read as any).raw || [], {
              groupId: client.group_id,
              login: client.mt5_login,
              currency: session.currency,
            }).catch(() => null);
            cursor = read.next;
            if (!cursor || !read.trades.length) break;
          }
          const complete = !cursor;
          const after = await recomputeState(svc, uid, {
            status: complete ? 'complete' : 'partial',
            complete,
            source: 'broker',
            ok: true,
            error: null,
            cursor: cursor || null,
          });
          return { ...base, outcome: complete ? 'complete' : 'partial', added, ...after };
        } catch (error: any) {
          // A session that could not be resolved carries its own plain reason
          // (temporarily unavailable, a held 422, an order in flight): that is
          // shown as it is, never as the account failing.
          const reason = error?.retryLater && error?.message ? str(error.message) : plainReason(error);
          // Never read from the broker yet: put the saved copy in the store so
          // this client is counted from real trades rather than as zero.
          if (!state?.positions) {
            try {
              const saved = await snapshotTrades(svc, uid);
              const stored = await storePositions(svc, uid, saved.trades, {
                groupId: client.group_id,
                source: 'snapshot',
                currency: saved.currency || session.currency,
              });
              added += stored.added;
            } catch {
              // the saved copy is best effort; the reason below still stands
            }
          }
          const after = await recomputeState(svc, uid, {
            status: added || state?.positions ? 'waiting' : 'none',
            complete: false,
            source: added ? 'snapshot' : state?.source || null,
            error: reason,
            cursor: cursor || null,
          });
          return { ...base, outcome: 'waiting', added, reason, ...after };
        }
      }),
    );
    processed.push(...settled);
    // Release the account, then pause before the next one opens.
    if (opts.spacingMs && i + conc < queue.length) {
      await new Promise((r) => setTimeout(r, opts.spacingMs));
    }
  }

  return {
    processed: processed.map((p) => ({
      name: p.name,
      group_name: p.group_name,
      outcome: p.outcome,
      added: p.added || 0,
      positions: p.positions ?? 0,
      earliest: p.earliest || null,
      profit_all: p.profit_all ?? 0,
      reason: p.reason || null,
    })),
    waiting: processed.filter((p) => p.outcome === 'waiting').length,
    complete: processed.filter((p) => p.outcome === 'complete').length,
  };
}

export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    const svc = base44.asServiceRole;
    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || 'run');

    // The owner runs this by hand; the scheduled workflow runs it with no user.
    // Nobody else may start a backfill pass.
    const system = !user;
    if (user && !isOwnerId(user.id)) {
      return Response.json({ error: 'Only the owner may run a history backfill.' }, { status: 403 });
    }

    let clients: any[] = [];
    if (user) {
      const net = await resolveIbNetwork(svc, user);
      if (!net.ok) return Response.json({ error: net.error }, { status: net.status });
      clients = net.clients || [];
    } else {
      clients = await allClients(svc);
    }

    if (action === 'seed') {
      const out = await seed(svc, clients, Array.isArray(body?.only) ? body.only : undefined);
      return Response.json({ ok: true, action, ...out });
    }

    // ── One named pass over exactly these members, one account at a time ─────
    // Reads only, spaced, each account released before the next opens. The
    // auto-execution engine's own session is never touched, and nothing here can
    // place an order or store a password.
    if (action === 'refresh_users') {
      const wanted = (Array.isArray(body?.user_ids) ? body.user_ids : []).map(String).filter(Boolean);
      if (!wanted.length) return Response.json({ error: 'user_ids is required.' }, { status: 400 });
      const people = await svc.entities.User.list().catch(() => []);
      const targets = rowsOf(people)
        .filter((u: any) => wanted.includes(str(u.id)))
        .map((u: any) => ({
          user_id: str(u.id),
          name: u.full_name || u.email || 'Client',
          group_id: str(u.group_id) || null,
          group_name: null,
        }));
      const engine = await svc.entities.AutoExecSetting
        .filter({ key: 'autoexec' }, { limit: 1 })
        .catch(() => ({ items: [] }));
      const engineSessionId = str(rowsOf(engine)[0]?.session_id);
      const openPairs = await svc.entities.AutoExecOrder
        .filter({ status: 'sent', closed_at: { $exists: false } }, { limit: 20 })
        .catch(() => ({ items: [] }));
      const spacingMs = Math.max(0, Number(body?.spacing_ms) || 1500);
      resetCounts();
      const out = await run(base44, svc, targets, targets.length, {
        force: true,
        spacingMs,
        engineSessionId,
        engineOpen: rowsOf(openPairs).length,
      });
      return Response.json({
        ok: true,
        action,
        asked: wanted.length,
        matched: targets.length,
        engine_open_pairs: rowsOf(openPairs).length,
        engine_skipped: out.processed.filter((p: any) => p.outcome === 'skipped_engine').length,
        sessions: snapshotCounts(),
        ...out,
      });
    }

    // ── One id per login ─────────────────────────────────────────────────────
    // Which of a login's two stored ids answers is adopted onto the linked
    // account; the other is cleared from the MT access request's field only.
    // No relay session is ever closed.
    if (action === 'heal_ids') {
      const wanted = (Array.isArray(body?.user_ids) ? body.user_ids : []).map(String).filter(Boolean);
      resetCounts();
      const out = await healDuplicateIds(base44, svc, wanted.length ? wanted : undefined);
      return Response.json({ ok: true, action, healed: out.healed.length, ...out });
    }

    const asked = Number(body?.limit);
    const cap = system ? 6 : 12;
    let limit = Math.min(Math.max(Number.isFinite(asked) ? asked : 6, 1), cap);
    // A scheduled pass draws on the same read allowance as the engine, so it
    // claims its share of the minute first and stands down while it is spent.
    // A pass the owner starts by hand is not held back.
    if (system) {
      const claim = await claimJobUnits(svc, Math.max(2, limit * 8));
      if (!claim.ok) return Response.json(stoodDown('ibHistoryBackfill', claim));
      limit = Math.min(limit, Math.max(1, Math.floor(claim.granted / 8)));
    }
    const out = await run(base44, svc, clients, limit);

    // A scheduled pass reports counts only — never a client's name.
    if (system) {
      return Response.json({
        ok: true,
        action: 'run',
        clients: clients.length,
        touched: out.processed.length,
        complete: out.complete,
        waiting: out.waiting,
      });
    }
    return Response.json({ ok: true, action: 'run', clients: clients.length, ...out });
  } catch (error: any) {
    return Response.json({ error: error?.message || 'Could not run the history backfill.' }, { status: 500 });
  }
}