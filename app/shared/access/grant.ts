// The ONE accept, and the ONE take-away.
//
// Every path that lets a client in calls grantClientAccess, and every path that
// takes access away calls revokeClientAccess — the IB Portal's Accept and
// Remove, being added to a group, and the MT5 review board's approve (which
// reaches this through approveAndSync). One write point means the request, the
// member's group, their access status and the portal's read cache can never
// disagree, which is exactly how an accepted client used to stay locked out.
import { forget, forgetShared } from '../db/read.ts';

// The IB portal keeps a 60-second read cache per action. Accepting changes what
// that cache would answer, so it is dropped for this invocation at the same
// moment the records are written — the portal and the client's gate then both
// read the new answer on their very next call.
function clearPortalCaches(svc: any) {
  forget(svc, 'ib:');
  forgetShared('ib:');
}

export type GrantArgs = {
  userId: any;
  groupId?: any;
  actorId?: any;
  rowId?: any;
  // The MT5 review board's approve restores a member who was revoked; an IB
  // accepting a join never undoes an admin's revocation.
  restore?: boolean;
};

export async function grantClientAccess(
  svc: any,
  args: GrantArgs,
): Promise<{ ok: boolean; requests: number; group_id?: string | null; error?: string }> {
  const { userId, groupId = null, actorId = null, rowId = null, restore = false } = args || ({} as GrantArgs);
  if (!userId) return { ok: false, requests: 0, error: 'A member is required.' };
  const uid = String(userId);
  const gid = groupId ? String(groupId) : null;
  // A group is what an accept grants; the MT5 board's approve may arrive with no
  // group at all, and then only the member's access is restored.
  if (!gid && !restore && !rowId) return { ok: false, requests: 0, error: 'A group is required.' };

  const at = new Date().toISOString();
  const patch = {
    status: 'accepted',
    decided_by: actorId ? String(actorId) : null,
    decided_at: at,
  };

  // 1. The request itself.
  let marked = 0;
  if (rowId) {
    const done = await svc.entities.ClientRequest
      .update(String(rowId), patch)
      .then(() => true)
      .catch(() => false);
    if (done) marked += 1;
  }
  const query: any = gid ? { user_id: uid, group_id: gid } : { user_id: uid };
  const page = await svc.entities.ClientRequest.filter(query, { limit: 50 }).catch(() => ({ items: [] }));
  const rows = page?.items || [];
  for (const row of rows) {
    if (!row?.id || row.status === 'accepted') continue;
    if (String(row.id) === String(rowId || '')) continue;
    await svc.entities.ClientRequest.update(row.id, patch).catch(() => null);
    marked += 1;
  }

  // 2. The member: their group, and their access granted.
  const member = await svc.entities.User.get(uid).catch(() => null);
  const memberPatch: Record<string, any> = {};
  if (gid && String(member?.group_id || '') !== gid) memberPatch.group_id = gid;
  if (member?.access_status !== 'active' && (restore || member?.access_status !== 'revoked')) {
    memberPatch.access_status = 'active';
  }
  if (Object.keys(memberPatch).length) {
    await svc.entities.User.update(uid, memberPatch).catch(() => null);
  }

  // 3. Any cache that would still answer the old way.
  clearPortalCaches(svc);

  return { ok: true, requests: marked, group_id: gid };
}

// The reverse: a declined request, or a client removed from an accepted one.
// It takes away exactly what the accept gave — the membership and the accepted
// join — and never touches the account, the MT5 details or their history.
export async function revokeClientAccess(
  svc: any,
  args: { userId: any; groupId?: any; actorId?: any; rowId?: any },
): Promise<{ ok: boolean; requests: number; error?: string }> {
  const { userId, groupId = null, actorId = null, rowId = null } = args || ({} as any);
  if (!userId) return { ok: false, requests: 0, error: 'A member is required.' };
  const uid = String(userId);
  const gid = groupId ? String(groupId) : null;
  const at = new Date().toISOString();
  const patch = {
    status: 'declined',
    decided_by: actorId ? String(actorId) : null,
    decided_at: at,
  };

  let marked = 0;
  if (rowId) {
    const done = await svc.entities.ClientRequest
      .update(String(rowId), patch)
      .then(() => true)
      .catch(() => false);
    if (done) marked += 1;
  }
  if (gid) {
    const page = await svc.entities.ClientRequest
      .filter({ user_id: uid, group_id: gid, status: 'accepted' }, { limit: 50 })
      .catch(() => ({ items: [] }));
    for (const row of page?.items || []) {
      if (!row?.id || String(row.id) === String(rowId || '')) continue;
      await svc.entities.ClientRequest.update(row.id, patch).catch(() => null);
      marked += 1;
    }
  }

  const member = await svc.entities.User.get(uid).catch(() => null);
  if (gid && String(member?.group_id || '') === gid) {
    await svc.entities.User.update(uid, { group_id: null }).catch(() => null);
  }
  // The group named on their MT5 request is cleared too, exactly as a decline
  // has always done: the application stays, the membership does not.
  if (gid) {
    const held = (await svc.entities.MTAccessRequest
      .filter({ user_id: uid, group_id: gid }, { sort: '-created_date', limit: 1 })
      .catch(() => ({ items: [] })))?.items?.[0] || null;
    if (held?.id) await svc.entities.MTAccessRequest.update(held.id, { group_id: null }).catch(() => null);
  }

  clearPortalCaches(svc);
  return { ok: true, requests: marked };
}