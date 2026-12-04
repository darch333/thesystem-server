import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { isOwnerId } from '../../shared/access/owner.ts';
import { claimJobUnits, stoodDown } from '../../shared/db/background.ts';
import { resolveIbNetwork } from '../../shared/ib/network.ts';
import { boardClients, runCapitalPass, readCapitalStates, capitalStatusCounts } from '../../shared/ib/capitalSync.ts';
import { cleanCapital } from '../../shared/ib/capitalClean.ts';

// ── The withdrawals backfill: every client, back to their first cash entry ───
//
// Runs on a schedule (base44/workflows/Withdrawals Backfill.jsonc), one bounded
// pass at a time. Each pass takes the clients that need work — never read first,
// then the retries that are due, then partial reads with older pages left, then
// the complete clients whose six-hourly refresh is due — and for each one reads
// their own stored session at background priority, page by page, back to the
// account's first entry.
//
// It never opens, rebinds, resets or closes a session, never places an order and
// stores nothing but the deposits and withdrawals themselves (plus the positions
// the same page carries, so the history pass does not read that account again).
// A client whose session is dead is retried with a growing backoff, for as long
// as it takes; the moment it answers, their full history is filled on that pass.
//
// The pass asks the background reserve for its share of the minute BEFORE it
// reads anything and stands down when that share is spent, so the Auto Execution
// engine's reads are never taken by it.
const SYSTEM_LIMIT = 8; // clients per scheduled pass
const OWNER_LIMIT = 12; // clients per pass the owner starts by hand
const UNITS_PER_CLIENT = 10; // about five entity reads each, at two reads a unit
const MINUTES_BETWEEN_PASSES = 5;

export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    const svc = base44.asServiceRole;
    const body = await req.json().catch(() => ({}));
    const system = !user;

    // The owner runs it by hand; the scheduled workflow runs it with no user.
    // Nobody else may start a pass — an IB reads the result through their portal.
    if (user && !isOwnerId(user.id)) {
      return Response.json({ error: 'Only the owner may run the withdrawals backfill.' }, { status: 403 });
    }

    const clients = user
      ? (await (async () => {
          const net = await resolveIbNetwork(svc, user);
          if (!net.ok) throw Object.assign(new Error(net.error), { status: net.status });
          return net.clients;
        })())
      : await boardClients(svc);

    // ── action: clean ─────────────────────────────────────────────────────────
    // Mark the duplicated and mirror-paired cash rows as ignored, keeping every
    // row. Stored data only: no broker is contacted, no session is touched.
    const action = String(body?.action || 'run');
    if (action === 'clean') {
      // The owner's whole network, a slice at a time: every client is visited
      // once, and a second run with `offset` picks up where the first stopped.
      const from = Math.max(0, Number(body?.offset) || 0);
      const list = clients.slice(from, from + 80);
      const results: any[] = [];
      for (const c of list) {
        results.push(await cleanCapital(svc, String(c.user_id), String(c.name || '')));
      }
      const touched = results.filter((r) => r.ignored.length);
      return Response.json({
        ok: true,
        action: 'clean',
        clients: clients.length,
        from,
        processed: results.length,
        clients_with_ignored_rows: touched.length,
        ignored_rows: results.reduce((n, r) => n + r.ignored.length, 0),
        results: touched,
      });
    }

    const asked = Number(body?.limit);
    const cap = system ? SYSTEM_LIMIT : OWNER_LIMIT;
    let limit = Math.min(Math.max(Number.isFinite(asked) ? asked : cap, 1), cap);

    // The share of the minute is claimed first, and stood down on when spent. A
    // pass the owner starts by hand is not held back by the reserve.
    let units: any = null;
    if (system) {
      const claim = await claimJobUnits(svc, Math.max(2, limit * UNITS_PER_CLIENT));
      if (!claim.ok) return Response.json(stoodDown('withdrawalsBackfill', claim));
      units = { granted: claim.granted, spent: claim.spent, cap: claim.cap };
      limit = Math.min(limit, Math.max(1, Math.floor(claim.granted / UNITS_PER_CLIENT)));
    }

    const states = await readCapitalStates(svc, clients.map((c: any) => String(c.user_id)));
    const before = capitalStatusCounts(states, clients.map((c: any) => String(c.user_id)));
    const out = await runCapitalPass(svc, clients, limit, { states });

    // What is still outstanding, and how long it will take at this rate.
    const pending = before.none + before.partial + before.waiting;
    const passes = limit > 0 ? Math.ceil(pending / limit) : 0;

    const summary = {
      ok: true,
      action: 'run',
      clients: clients.length,
      per_run: limit,
      background_units: units,
      touched: out.processed.length,
      complete: out.complete,
      partial: out.partial,
      waiting: out.waiting,
      counts_before: before,
      outstanding: pending,
      passes_to_finish: passes,
      eta_minutes: passes * MINUTES_BETWEEN_PASSES,
    };

    // A scheduled pass reports counts only — never a client's name.
    if (system) return Response.json(summary);

    return Response.json({
      ...summary,
      processed: out.processed.map((p: any) => ({
        name: p.name,
        group_name: p.group_name,
        outcome: p.outcome,
        entries: p.entries ?? 0,
        earliest: p.earliest || null,
        reason: p.reason || null,
      })),
    });
  } catch (error: any) {
    return Response.json({ error: error?.message || 'Could not run the withdrawals backfill.' }, { status: 500 });
  }
}