import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';

// Overview for a group admin: the group they manage plus its pending requests
// and approved clients. Only the assigned admin_user of a Group may call this.
// The encrypted MT5 password is never returned to the client.
function publicRow(r, connectedIds) {
  return {
    id: r.id,
    user_id: r.user_id,
    name: r.name,
    phone: r.phone || null,
    access_code: r.access_code || null,
    mt5_server: r.mt5_server,
    mt5_login: r.mt5_login,
    status: r.status,
    session_error: r.session_error || null,
    // True when this client already holds a working session, so a screen never
    // shows an old connection error for someone who is connected now.
    connected: Boolean(r.fx_session_id || connectedIds?.has(String(r.user_id))),
    submitted_at: r.submitted_at,
    reviewed_at: r.reviewed_at
  };
}

export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) {
      return Response.json({ error: 'Unauthorised' }, { status: 401 });
    }

    const groupsPage = await base44.asServiceRole.entities.Group.filter({ admin_user: user.id }, { limit: 10 });
    const group = groupsPage.items?.[0] || null;
    if (!group) {
      return Response.json({ not_group_admin: true });
    }

    const reqPage = await base44.asServiceRole.entities.MTAccessRequest.filter(
      { group_id: group.id },
      { sort: '-submitted_at', limit: 200 }
    );
    const requests = reqPage.items || [];

    const userIds = [...new Set(requests.map((r) => r.user_id).filter(Boolean))];
    const users = {};
    for (const uid of userIds) {
      const u = await base44.asServiceRole.entities.User.get(uid).catch(() => null);
      if (u) users[uid] = { full_name: u.full_name, email: u.email };
    }

    // Which of these members already hold a working session — on their own
    // account record, which is where the canonical id lives. One read, only
    // for this group's members.
    const connectedUsers = new Set<string>();
    if (userIds.length) {
      const accPage = await base44.asServiceRole.entities.FxAccount
        .filter({ owner_user_id: { $in: userIds } }, { limit: 300 })
        .catch(() => ({ items: [] }));
      for (const a of accPage?.items || []) {
        if (a?.fx_session_id && a?.status !== 'error') connectedUsers.add(String(a.owner_user_id));
      }
    }

    // SIGNALS ARE NOT ROUTED ANY MORE. Every group and every client receives
    // every signal, so this page no longer lists a group's own slice of the
    // board and no longer offers a per-signal client pick. The keys stay in the
    // response so nothing that reads this shape has to change.
    const channels: any[] = [];
    const ticked: string[] = [];
    const signals: any[] = [];

    return Response.json({
      group: { id: group.id, name: group.name },
      pending: requests.filter((r) => r.status === 'pending').map((r) => publicRow(r, connectedUsers)),
      approved: requests.filter((r) => r.status === 'approved').map((r) => publicRow(r, connectedUsers)),
      users,
      channels,
      ticked_channels: ticked,
      signals
    });
  } catch {
    return Response.json({ error: 'Failed to load group overview' }, { status: 500 });
  }
}