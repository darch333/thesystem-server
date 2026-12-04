import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';

// Auto-grants the app-admin role the moment an invited email signs up — no
// manual promotion afterwards. Called by the "Admin Invite Auto-Grant"
// workflow on signup/login; the workflow runs as the app admin (its creator),
// so the me() + role guard below is the required caller check.
export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role !== 'admin') return Response.json({ error: 'Forbidden' }, { status: 403 });

    const body = await req.json().catch(() => ({}));
    const userId = body.user_id;
    const email = String(body.email || '').trim().toLowerCase();
    if (!userId || !email) return Response.json({ granted: false, reason: 'missing_user_or_email' });

    const invitePage = await base44.asServiceRole.entities.AdminInvite.filter(
      { email, status: 'pending' },
      { limit: 1 }
    );
    const invite = invitePage.items?.[0];
    if (!invite) return Response.json({ granted: false, reason: 'no_pending_invite' });

    // Promote the account immediately, then optionally make them the admin of
    // the group picked on the invite.
    await base44.asServiceRole.entities.User.update(userId, { role: 'admin' });
    await base44.asServiceRole.entities.AdminInvite.update(invite.id, {
      status: 'used',
      consumed_at: new Date().toISOString()
    });

    let groupName = null;
    if (invite.group_id) {
      const group = await base44.asServiceRole.entities.Group.get(invite.group_id).catch(() => null);
      if (group) {
        await base44.asServiceRole.entities.Group.update(group.id, { admin_user: userId });
        groupName = group.name;
      }
    }

    return Response.json({ granted: true, group: groupName });
  } catch (error) {
    return Response.json({ error: 'Failed to process admin invite' }, { status: 500 });
  }
}