import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { approveAndSync } from '../../shared/mtaccess/approve.ts';
import { brokerIssue } from '../../shared/mtaccess/broker.ts';
import { rowsOf, str, sleep } from '../../shared/db/cache.ts';

// Approves MT5 access requests by itself, so nobody sits on "pending".
//
//  - { request_id }  one request, straight away (the entity trigger on a new request).
//  - no body          a sweep: the oldest pending requests, a few at a time, spaced out
//                     so the broker is never hit with a burst of logins.
//
// Approval is never rolled back when the broker session fails: the request stays
// approved and carries the broker's reason in session_error, exactly as a manual
// approval does. A request for a broker the platform is not built for is left
// pending with the reason written on it (and skipped by later sweeps).
const MAX_PER_SWEEP = 5;
const GAP_MS = 15000;
const BUDGET_MS = 200000;
const SKIP_PREFIX = 'Not auto-approved:';
const FRESH_MS = 30 * 60 * 1000;

async function approveOne(base44: any, request: any) {
  const svc = base44.asServiceRole;
  const broker = brokerIssue(request.mt5_server);
  if (broker) {
    await svc.entities.MTAccessRequest.update(request.id, { session_error: `${SKIP_PREFIX} ${broker.error}` }).catch(() => null);
    return { id: request.id, action: 'skipped', reason: broker.error };
  }
  const age = Date.now() - (Date.parse(str(request.submitted_at)) || Date.now());
  // Old backlog failures are recorded on the request, not pushed to the owner one by one.
  const out = await approveAndSync(base44, request, { quiet: age > FRESH_MS });
  return { id: request.id, action: out?.ok ? 'connected' : 'approved_not_connected', error: out?.ok ? undefined : out?.error };
}

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const svc = base44.asServiceRole;
    const body = await req.json().catch(() => ({}));

    if (body?.request_id) {
      const r = await svc.entities.MTAccessRequest.get(body.request_id).catch(() => null);
      if (!r || r.status !== 'pending') return Response.json({ ok: true, ran: 0, note: 'not pending' });
      return Response.json({ ok: true, ran: 1, results: [await approveOne(base44, r)] });
    }

    const page = await svc.entities.MTAccessRequest.filter({ status: 'pending' }, { sort: 'submitted_at', limit: 200 }).catch(() => ({ items: [] }));
    const queue = rowsOf(page).filter((r: any) => !str(r.session_error).startsWith(SKIP_PREFIX)).slice(0, MAX_PER_SWEEP);
    const started = Date.now();
    const results: any[] = [];
    for (const r of queue) {
      if (Date.now() - started > BUDGET_MS) break;
      results.push(await approveOne(base44, r).catch((e: any) => ({ id: r.id, action: 'error', error: String(e?.message || e).slice(0, 120) })));
      await sleep(GAP_MS);
    }
    return Response.json({ ok: true, ran: results.length, waiting: Math.max(0, rowsOf(page).length - results.length), results });
  } catch {
    return Response.json({ error: 'Auto approval failed' }, { status: 500 });
  }
}
