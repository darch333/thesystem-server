import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { reviewerRole, canReviewRequest } from '../../shared/access/ib.ts';
import { approveAndSync } from '../../shared/mtaccess/approve.ts';
import { brokerIssue } from '../../shared/mtaccess/broker.ts';

// Reviews an MT5 access request.
//
// Approving also opens the member's FXRelayer session from the stored
// (encrypted) MT5 credentials, and is never rolled back when that session
// fails: the request stays approved and is flagged with session_error so the
// board can show it and retry.
//
// Two kinds of reviewer may call this: an app admin, who acts on any group's
// request, and an IB — a member an admin has labelled IB — who acts only on the
// requests of the groups they own, so their own clients never wait on an admin.
// Rejecting is written here too, because an IB holds no write on other members'
// request records.
export default async function(req: any) {
  try {
    const base44 = createClientFromRequest(req);

    const user = await base44.auth.me().catch(() => null);
    if (!user) {
      return Response.json({ error: 'Unauthorised' }, { status: 401 });
    }

    const svc = base44.asServiceRole;
    const reviewer = await reviewerRole(svc, user);
    if (!reviewer.admin && !reviewer.ib) {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    const body = await req.json().catch(() => ({}));
    const id = body?.id;
    if (!id) {
      return Response.json({ error: 'id is required' }, { status: 400 });
    }

    const request = await svc.entities.MTAccessRequest.get(id).catch(() => null);
    if (!request) {
      return Response.json({ error: 'Request not found' }, { status: 404 });
    }

    // Any app admin may act on any group's request, exactly as the owner can.
    // An IB acts only on their own clients: a request carrying a code belonging
    // to a group they own. Anybody else's request is not theirs to decide.
    if (!(await canReviewRequest(svc, user, reviewer, request.group_id))) {
      return Response.json({ error: 'That request is not for one of your groups.' }, { status: 403 });
    }

    const closing = body?.status === 'rejected' || body?.status === 'revoked';
    if (!closing && request.status === 'rejected') {
      return Response.json({ error: 'This request was rejected' }, { status: 409 });
    }

    // Rejecting closes the application; revoking locks an approved client out of
    // the app until they reapply. MT5 details are kept either way.
    if (closing) {
      const patch: any = { status: body.status, reviewed_at: new Date().toISOString() };
      if (body?.clear_session) {
        patch.fx_session_id = null;
        patch.session_error = null;
        patch.session_synced_at = null;
      }
      await svc.entities.MTAccessRequest.update(id, patch);
      return Response.json({ ok: true, status: body.status });
    }

    // The MT5 password is never logged and never echoed back in any failure.
    // One broker only: a request queued before that rule existed can never be
    // approved into a connection the platform was not built for.
    const broker = brokerIssue(request.mt5_server);
    if (broker) {
      return Response.json({ ok: false, field: broker.field, error: broker.error }, { status: 409 });
    }
    return Response.json(await approveAndSync(base44, request));
  } catch {
    return Response.json({ error: 'Approval failed' }, { status: 500 });
  }
}