import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { runPortalAction } from '../../shared/ib/portal.ts';

// The IB portal's endpoint. All of the work lives in shared/ib/portal.ts, so the
// Portal Health check runs this exact logic for a named person rather than a
// second copy of it. Here: who is calling, and nothing else.
export default async function (req) {
  let user: any = null;
  try {
    const base44 = createClientFromRequest(req);
    user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorised' }, { status: 401 });
    const body = await req.json().catch(() => ({}));
    return await runPortalAction(base44.asServiceRole, user, body);
  } catch (error: any) {
    return Response.json({ error: error?.message || 'Could not load the IB portal' }, { status: 500 });
  }
}