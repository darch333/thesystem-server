import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { approveAndSync } from '../../shared/mtaccess/approve.ts';

// Group-admin actions on their own group's MT5 access requests:
// approve (also opens the FXRelayer session), reject, and revoke.
// Only the assigned admin_user of the request's group may act.
export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) {
      return Response.json({ error: 'Unauthorised' }, { status: 401 });
    }

    const body = await req.json().catch(() => ({}));
    const { id, action } = body || {};
    if (!id || !['approve', 'reject', 'revoke'].includes(action)) {
      return Response.json({ error: 'id and a valid action are required' }, { status: 400 });
    }

    const request = await base44.asServiceRole.entities.MTAccessRequest.get(id).catch(() => null);
    if (!request) {
      return Response.json({ error: 'Request not found' }, { status: 404 });
    }
    if (!request.group_id) {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }
    const group = await base44.asServiceRole.entities.Group.get(request.group_id).catch(() => null);
    if (!group || group.admin_user !== user.id) {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    if (action === 'approve') {
      if (request.status === 'rejected') {
        return Response.json({ error: 'This request was rejected' }, { status: 409 });
      }
      // The MT5 password is never logged and never echoed back in any failure.
      return Response.json(await approveAndSync(base44, request));
    }

    // Reject closes the application; revoke locks an approved client out of
    // the app until they reapply. MT5 details and the session id are kept.
    const status = action === 'reject' ? 'rejected' : 'revoked';
    await base44.asServiceRole.entities.MTAccessRequest.update(id, {
      status,
      reviewed_at: new Date().toISOString()
    });
    return Response.json({ ok: true, status });
  } catch {
    return Response.json({ error: 'Action failed' }, { status: 500 });
  }
}