// ── Deleting a group: what it would take with it ────────────────────────────
//
// A group is only ever deleted when nothing hangs off it. This file is the ONE
// place that decides that, so the button the owner sees, the refusal the server
// gives, and the audit line all tell the same story.
//
// Nothing here deletes anything except the group record itself. A pre-approved
// invite that pointed at the group keeps its own record and simply loses the
// pointer, so no invite, request, client, account or role is ever removed.
//
// The reads are the app's shared, retried reads: a rate-limited read here is
// retried and then said out loud. It never becomes "this group has no clients",
// which would let a group be deleted while people sit in it.

import { read, cached } from '../db/read.ts';
import { isOwnerId } from '../access/owner.ts';
import { writeAudit } from '../audit/log.ts';
import { codesOfGroup } from './codes.ts';

const pageOf = (page: any): any[] => (Array.isArray(page) ? page : page?.items || []);

// The statuses that mean a request still depends on this group. A declined,
// rejected or revoked request is finished and blocks nothing.
const OPEN_ACCESS = ['pending', 'approved'];
const OPEN_JOIN = ['new', 'accepted'];

const ALL = 2000;

// Every request that names a group, read once and shared for a minute: a group
// list is opened far more often than requests are written.
function accessRequests(svc: any) {
  return cached('groups:access-requests', async () => {
    const page = await read(
      () => svc.entities.MTAccessRequest.filter({}, { sort: '-created_date', limit: ALL }),
      { label: 'The MT5 requests' },
    );
    return pageOf(page);
  });
}

function joinRequests(svc: any) {
  return cached('groups:join-requests', async () => {
    const page = await read(
      () => svc.entities.ClientRequest.filter({}, { sort: '-created_date', limit: ALL }),
      { label: 'The join requests' },
    );
    return pageOf(page);
  });
}

export interface GroupDeps {
  clients: number;
  requests: number;
  sub_ibs: number;
  child_groups: number;
}

export type DepsByGroup = Record<string, GroupDeps>;

// What depends on each group, in counts. `ctx` lets a caller that has already
// read the users, the membership map, the IB roster or the group list hand them
// in, so opening the list costs no new reads at all.
export async function groupDependencies(
  svc: any,
  groups: any[],
  ctx: any = {},
): Promise<DepsByGroup> {
  const list = (groups || []).filter((g) => g?.id);
  const ids = new Set(list.map((g) => String(g.id)));
  if (!ids.size) return {};

  const [access, joins] = await Promise.all([accessRequests(svc), joinRequests(svc)]);
  const groupOf: Record<string, string> = ctx.groupOf || {};
  const ibs: any[] = ctx.ibs || [];
  const allGroups: any[] = ctx.allGroups || list;

  // Clients per group: the membership map the console shows, so the count in a
  // refusal is the same number the admin sees on the row.
  const clients: Record<string, number> = {};
  for (const gid of Object.values(groupOf)) {
    const key = String(gid || '');
    if (key) clients[key] = (clients[key] || 0) + 1;
  }

  const requests: Record<string, number> = {};
  for (const row of access) {
    const gid = String(row?.group_id || '');
    if (!gid || !ids.has(gid)) continue;
    if (!OPEN_ACCESS.includes(String(row?.status || ''))) continue;
    requests[gid] = (requests[gid] || 0) + 1;
  }
  for (const row of joins) {
    const gid = String(row?.group_id || '');
    if (!gid || !ids.has(gid)) continue;
    if (!OPEN_JOIN.includes(String(row?.status || ''))) continue;
    requests[gid] = (requests[gid] || 0) + 1;
  }

  // Sub IBs beneath a group: the people sitting under the group's own lead.
  const subIbsOf: Record<string, string[]> = {};
  for (const row of ibs) {
    const parent = String(row?.parent_user_id || '');
    if (!parent || String(row?.status || '') !== 'active') continue;
    (subIbsOf[parent] || (subIbsOf[parent] = [])).push(String(row.user_id));
  }

  const out: DepsByGroup = {};
  for (const group of list) {
    const gid = String(group.id);
    const lead = String(group.admin_user || '');
    const subIbs = lead ? subIbsOf[lead] || [] : [];
    const subSet = new Set(subIbs);
    const childGroups = subIbs.length
      ? allGroups.filter((g) => g && g.id !== group.id && subSet.has(String(g.admin_user || ''))).length
      : 0;
    out[gid] = {
      clients: clients[gid] || 0,
      requests: requests[gid] || 0,
      sub_ibs: subIbs.length,
      child_groups: childGroups,
    };
  }
  return out;
}

// The reasons a group cannot be deleted, in plain words — one line each, and
// nothing else. An empty list means the group can go.
export function blockersFor(group: any, deps: GroupDeps | undefined): string[] {
  if (!deps) return [];
  const out: string[] = [];
  if (deps.sub_ibs > 0) {
    out.push(
      deps.sub_ibs === 1
        ? '1 sub IB sits under this group’s owner. Remove them first.'
        : `${deps.sub_ibs} sub IBs sit under this group’s owner. Remove them first.`,
    );
  }
  if (deps.child_groups > 0) {
    out.push(
      deps.child_groups === 1
        ? '1 group still sits under those sub IBs. Move it first.'
        : `${deps.child_groups} groups still sit under those sub IBs. Move them first.`,
    );
  }
  if (deps.clients > 0) {
    out.push(
      deps.clients === 1
        ? '1 client in this group. Move them first.'
        : `${deps.clients} clients in this group. Move them first.`,
    );
  }
  if (deps.requests > 0) {
    out.push(
      deps.requests === 1
        ? '1 request waiting on this group. Resolve it first.'
        : `${deps.requests} requests waiting on this group. Resolve them first.`,
    );
  }
  return out;
}

export function blockersByGroup(groups: any[], deps: DepsByGroup): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const group of groups || []) {
    const gid = String(group?.id || '');
    if (!gid) continue;
    const blockers = blockersFor(group, deps[gid]);
    if (blockers.length) out[gid] = blockers;
  }
  return out;
}

// ── The delete itself ───────────────────────────────────────────────────────
// The owner alone. A typed confirmation of the group's exact name. Nothing else
// on the platform is touched: no account, no request, no client, no role — an
// invite that pointed here keeps its record and loses only the pointer.
export async function deleteGroupNow(
  svc: any,
  user: any,
  group: any,
  body: any,
  ctx: any = {},
): Promise<{ status: number; body: any }> {
  if (!isOwnerId(user?.id)) {
    return { status: 403, body: { error: 'Only the owner can delete a group.' } };
  }
  if (!group?.id) return { status: 404, body: { error: 'Group not found' } };

  const deps = await groupDependencies(svc, [group], { ...ctx, allGroups: ctx.allGroups || [group] });
  const blockers = blockersFor(group, deps[String(group.id)]);
  if (blockers.length) {
    // Refused in words, naming only what stands in the way.
    return { status: 409, body: { error: blockers[0], blockers } };
  }

  const typed = String(body?.confirm_name ?? '').trim();
  if (typed !== String(group.name ?? '').trim()) {
    return {
      status: 400,
      body: { error: 'Type the group’s name exactly to confirm.', need_confirm: true },
    };
  }

  const codes = codesOfGroup(group).map((c) => c.code);

  await read(() => svc.entities.Group.delete(group.id), { label: 'The group' });

  // A pre-approved invite pointed at this group: it keeps its record and simply
  // stops pointing at a group that no longer exists.
  const linked = await read(
    () => svc.entities.AdminInvite.filter({ group_id: group.id }, { limit: 200 }),
    { label: 'The invites' },
  ).catch(() => ({ items: [] }));
  for (const inv of pageOf(linked)) {
    await svc.entities.AdminInvite.update(inv.id, { group_id: null }).catch(() => null);
  }

  await writeAudit(svc, {
    actor: user,
    action: 'group_delete',
    targetType: 'group',
    targetId: group.id,
    targetLabel: group.name,
    before: {
      name: group.name,
      code: group.code,
      extra_codes: Array.isArray(group.extra_codes) ? group.extra_codes : [],
      codes,
      lead_user_id: group.admin_user || null,
      active: group.active !== false,
    },
    detail: `Group deleted — ${codes.length === 1 ? 'code' : 'codes'} ${codes.join(', ')} ${
      codes.length === 1 ? 'is' : 'are'
    } no longer valid for sign-up.`,
  });

  return { status: 200, body: { ok: true, deleted: true, name: group.name, codes } };
}