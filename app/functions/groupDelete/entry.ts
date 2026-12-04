import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { allGroups } from '../../shared/access/ibnetwork.ts';
import { deleteGroupNow } from '../../shared/groups/delete.ts';

// Delete one group — the owner's action alone.
//
// The server, not the screen, decides: everyone else is refused here even if
// they call this directly. A group with clients, with pending or accepted
// requests, or with sub IBs and their groups beneath it is refused in words and
// kept. The owner must type the group's exact name back as the confirmation.
//
// Deleting touches the group (and its extra codes, which live on it) and writes
// one audit line. No user account, request, client, role, trade or session is
// touched, and there is no bulk delete.
export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch((e) => (e.status === 401 ? null : Promise.reject(e)));
    if (!user) return Response.json({ error: 'Unauthorised' }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    const groupId = String(body?.group_id || '');
    if (!groupId) return Response.json({ error: 'group_id is required' }, { status: 400 });

    const svc = base44.asServiceRole;
    const group = await svc.entities.Group
      .get(groupId)
      .catch((e) => (e.status === 404 ? null : Promise.reject(e)));
    if (!group) return Response.json({ error: 'Group not found' }, { status: 404 });

    // The whole group list is needed to see whether other groups hang beneath
    // this one's sub IBs. It is the same shared, retried read the console uses.
    const groups = await allGroups(svc).catch(() => [group]);

    const out = await deleteGroupNow(svc, user, group, body, { allGroups: groups });
    return Response.json(out.body, { status: out.status });
  } catch (error: any) {
    return Response.json(
      { error: error?.message || 'Could not delete the group' },
      { status: 500 },
    );
  }
}