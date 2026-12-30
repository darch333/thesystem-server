import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { resolveAccessDecision } from '../../shared/access/gate.ts';
import { billingFor, enforcing } from '../../shared/billing/state.ts';
import { isOwnerId } from '../../shared/access/owner.ts';
import { isTesterEmail } from '../../shared/access/testers.ts';

// The single access decision the app gate uses. The gate itself is one shared
// function (shared/access/gate.ts) so the answer an IB's Accept produces and the
// answer the client's own screen reads can never drift apart.
export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorised' }, { status: 401 });

    const answer = await resolveAccessDecision(base44, user);
    // Billing rides along on the same answer. Only the app's owner is never billed: admins, IBs and group
    // owners pay like everyone else (one person can still be excused with billing-set.mts <email> exempt).
    // When billing is off this is a no-op.
    if (answer?.allowed && enforcing(user)) {
      answer.billing = await billingFor(base44.asServiceRole, user, { exempt: isOwnerId(user.id) || isTesterEmail(user.email) }).catch(() => null);
    }
    return Response.json(answer);
  } catch {
    return Response.json({ error: 'Access check failed' }, { status: 500 });
  }
}