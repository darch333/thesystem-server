import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { reviewerRole, ownedGroupIds } from '../../shared/access/ib.ts';

// The MT5 review board's one data source, scoped on the server.
//  - an app admin — the owner included — sees every group's requests
//  - an IB (a member labelled IB) sees only the requests that came in with a
//    code belonging to a group they own — their own clients, nobody else's
// An IB holds no read on other members' request records, so the list is built
// here with the service role. Only the fields the board shows are returned: the
// encrypted MT5 password never leaves the database, and no session id, token or
// trade record is included.
function boardRow(r: any) {
  return {
    id: r.id,
    user_id: r.user_id || null,
    name: r.name || null,
    phone: r.phone || null,
    access_code: r.access_code || null,
    group_id: r.group_id || null,
    mt5_server: r.mt5_server || null,
    mt5_login: r.mt5_login || null,
    status: r.status,
    session_error: r.session_error || null,
    blocked_at: r.blocked_at || null,
    submitted_at: r.submitted_at || null,
    reviewed_at: r.reviewed_at || null
  };
}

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

    // An app admin — the owner holds that same role — reviews every group's
    // requests, exactly as the owner does. An IB reviews their own clients and
    // nobody else's: the requests carrying one of their own groups' codes. An IB
    // who owns no group yet has an empty board, never the whole queue.
    const ownIds = reviewer.admin ? null : await ownedGroupIds(svc, String(user.id));
    if (ownIds && !ownIds.length) {
      return Response.json({
        pending: [], failed: [], users: {}, groups: {}, scope_group_ids: [], is_admin: false, is_ib: true,
      });
    }
    const scoped = ownIds ? { group_id: { $in: ownIds } } : {};

    const [pendingPage, failedPage, groupPage, userList] = await Promise.all([
      svc.entities.MTAccessRequest.filter({ status: 'pending', ...scoped }, { sort: '-submitted_at', limit: 100 }),
      svc.entities.MTAccessRequest.filter(
        { status: 'approved', session_error: { $ne: null }, ...scoped },
        { sort: '-reviewed_at', limit: 50 }
      ),
      svc.entities.Group.filter({}, { limit: 100 }).catch(() => ({ items: [] })),
      svc.entities.User.list().catch(() => [])
    ]);

    const pending = (pendingPage.items || []).map(boardRow);
    const failed = (failedPage.items || []).map(boardRow);

    // Only the groups and the applicants this board actually shows.
    const groupIds = [...new Set([...pending, ...failed].map((r) => r.group_id).filter(Boolean))];
    const groups = Object.fromEntries(
      (groupPage.items || [])
        .filter((g: any) => groupIds.includes(g.id))
        .map((g: any) => [g.id, { name: g.name, code: g.code || '' }])
    );

    const userIds = new Set([...pending, ...failed].map((r) => r.user_id).filter(Boolean));
    const allUsers = Array.isArray(userList) ? userList : (userList?.items || []);
    const users = Object.fromEntries(
      allUsers
        .filter((u: any) => userIds.has(u.id))
        .map((u: any) => [u.id, { full_name: u.full_name || null, email: u.email || null }])
    );

    return Response.json({
      pending,
      failed,
      users,
      groups,
      scope_group_ids: ownIds || [],
      is_admin: reviewer.admin,
      is_ib: reviewer.ib
    });
  } catch {
    return Response.json({ error: 'Could not load the requests' }, { status: 500 });
  }
}