import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { resolveAccessDecision } from '../../shared/access/gate.ts';

// The single access decision the app gate uses. The gate itself is one shared
// function (shared/access/gate.ts) so the answer an IB's Accept produces and the
// answer the client's own screen reads can never drift apart.
export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorised' }, { status: 401 });

    const answer = await resolveAccessDecision(base44, user);
    return Response.json(answer);
  } catch {
    return Response.json({ error: 'Access check failed' }, { status: 500 });
  }
}