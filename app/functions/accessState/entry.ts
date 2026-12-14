import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { resolveAccessDecision } from '../../shared/access/gate.ts';
import { billingFor, enforcing } from '../../shared/billing/state.ts';

// The single access decision the app gate uses. The gate itself is one shared
// function (shared/access/gate.ts) so the answer an IB's Accept produces and the
// answer the client's own screen reads can never drift apart.
export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorised' }, { status: 401 });

    const answer = await resolveAccessDecision(base44, user);
    // Billing rides along on the same answer. Staff are exempt; when billing is off this is a no-op.
    if (answer?.allowed && enforcing(user)) {
      const staff = answer.via === 'admin' || answer.via === 'admin_linked' || answer.via === 'ib' || answer.is_ib || answer.leads_group || answer.scope === 'admin' || answer.scope === 'group' || answer.scope === 'owner';
      answer.billing = await billingFor(base44.asServiceRole, user, { exempt: !!staff }).catch(() => null);
    }
    return Response.json(answer);
  } catch {
    return Response.json({ error: 'Access check failed' }, { status: 500 });
  }
}