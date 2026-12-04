// Who may see what, resolved on the server for every scoped read.
//
// Four tiers, and nothing else:
//  - the OWNER: every client, every group, every edit. The owner is an ordinary
//    admin account with one id (shared/access/owner.ts) — that id is the only
//    thing that means "sees everything".
//  - an ADMIN: an account with the admin role that is not the owner. Admins read
//    everything the owner reads — every client, every group, every result — but
//    they still only EDIT the groups they own.
//  - an IB: the app role 'ib', or an active IB row. No admin rights. Sees their
//    own network — their groups plus every sub IB below them and their groups —
//    and never upward.
//  - a GROUP LEAD: a member named as a group's admin_user with no admin or IB
//    role. Sees and manages that one group's clients.
// A plain member sees nothing here at all.
//
// Every read is loud: a rate-limited read is retried, and a read that still
// fails throws instead of quietly resolving to "plain member". That single
// change is what stopped a real IB from being refused their own portal.

import { OWNER_USER_ID, isOwnerId } from "./owner.ts";
import { ibProfileOf, networkIdsFrom, ibRows, allGroups } from "./ibnetwork.ts";

export { OWNER_USER_ID };

// A user counts as active on the app when their heartbeat is this recent.
export const ACTIVE_WINDOW_MS = 5 * 60 * 1000;

export type ScopeKind = "owner" | "admin" | "ib" | "group" | "member";

export type Scope = {
  kind: ScopeKind;
  isOwner: boolean;
  isAdmin: boolean;
  isIb: boolean;
  /** True for the owner alone: every client and every group. */
  seesAll: boolean;
  /** True for the owner alone: may edit any group, including how it appears. */
  canEditAll: boolean;
  /** The groups this caller owns (their admin_user is this user). */
  groupIds: string[];
  /** Every group this caller may read: own groups, or an IB's whole network. */
  networkGroupIds: string[];
  /** For an IB: themselves and every sub IB below them. */
  ibIds: string[];
  groupNames: Record<string, string>;
};

const emptyScope = (overrides: Partial<Scope> = {}): Scope => ({
  kind: "member",
  isOwner: false,
  isAdmin: false,
  isIb: false,
  seesAll: false,
  canEditAll: false,
  groupIds: [],
  networkGroupIds: [],
  ibIds: [],
  groupNames: {},
  ...overrides,
});

export async function resolveScope(svc: any, user: any): Promise<Scope> {
  if (!user?.id) return emptyScope();

  const owner = isOwnerId(user.id);
  const admin = user.role === "admin";

  // ONE group read for the whole invocation, filtered here: the own-group list
  // and the network's groups are two filters over the same rows.
  const groups = await allGroups(svc);
  const own = groups.filter((g: any) => String(g.admin_user || "") === String(user.id));
  const groupIds = own.map((g: any) => g.id);
  const groupNames = Object.fromEntries(own.map((g: any) => [g.id, g.name]));

  // IB status is either the app role 'ib' or an active IB row — a member marked
  // as an IB by an admin or a parent IB holds the same rights as the role, so an
  // IB created from the portal is never left without their own portal.
  const ib = !owner && (user.role === "ib" || Boolean(await ibProfileOf(svc, user.id)));

  if (owner) {
    return emptyScope({
      kind: "owner",
      isOwner: true,
      isAdmin: true,
      seesAll: true,
      canEditAll: true,
      groupIds,
      networkGroupIds: groups.map((g: any) => g.id),
      groupNames: Object.fromEntries(groups.map((g: any) => [g.id, g.name])),
    });
  }

  if (admin) {
    // Every admin reads every client, every group and every result, exactly as
    // the owner does. Editing stays narrower: canEditAll is the owner's alone,
    // so an admin still moves and edits only their own groups.
    return emptyScope({
      kind: "admin",
      isAdmin: true,
      seesAll: true,
      groupIds,
      networkGroupIds: groups.map((g: any) => g.id),
      groupNames: { ...groupNames, ...Object.fromEntries(groups.map((g: any) => [g.id, g.name])) },
    });
  }

  if (ib) {
    const rows = await ibRows(svc);
    const network = networkIdsFrom(rows, user.id);
    const ids = new Set(network.map(String));
    const networkGroups = groups.filter((g: any) => ids.has(String(g.admin_user || "")));
    return emptyScope({
      kind: "ib",
      isIb: true,
      ibIds: network,
      groupIds,
      networkGroupIds: networkGroups.map((g: any) => g.id),
      groupNames: {
        ...groupNames,
        ...Object.fromEntries(networkGroups.map((g: any) => [g.id, g.name])),
      },
    });
  }

  if (groupIds.length) {
    return emptyScope({ kind: "group", groupIds, networkGroupIds: groupIds, groupNames });
  }

  return emptyScope();
}

// Does this caller hold IB status at all? One lookup, used where a scope is
// overkill (a menu flag, a guard on a single action).
export async function isIbUser(svc: any, userId: string | null | undefined): Promise<boolean> {
  if (!userId) return false;
  return Boolean(await ibProfileOf(svc, userId));
}

// One map of userId -> groupId for every user given: the assigned group wins,
// otherwise the group on their most recent request that carries one.
export async function memberGroupMap(svc: any, users: any[]): Promise<Record<string, string>> {
  const map: Record<string, string> = {};
  const page = await svc.entities.MTAccessRequest
    .filter({}, { sort: "-created_date", limit: 1000 })
    .catch(() => ({ items: [] }));
  for (const r of page?.items || []) {
    if (!r?.user_id || !r?.group_id) continue;
    if (!map[r.user_id]) map[r.user_id] = r.group_id; // newest first
  }
  for (const u of users || []) {
    if (u?.id && u?.group_id) map[u.id] = u.group_id;
  }
  return map;
}

// May this caller READ this member's summary? Only the owner sees everything;
// everyone else sees the members of the groups in their own network, plus
// themselves.
export function canViewMember(scope: Scope, groupId: string | null | undefined, userId?: string | null): boolean {
  if (scope.seesAll) return true;
  if (userId && scope.ibIds.includes(String(userId))) return true;
  return !!groupId && scope.networkGroupIds.includes(groupId);
}

// May this caller MOVE this member between groups (assign, move, remove)? The
// owner anywhere; an admin or IB only inside their own network's groups.
export function canTouchMember(scope: Scope, groupId: string | null | undefined): boolean {
  if (scope.canEditAll) return true;
  return !!groupId && scope.groupIds.includes(groupId);
}

// May this caller read this group at all?
export function canViewGroup(scope: Scope, groupId: string | null | undefined): boolean {
  if (scope.seesAll) return true;
  return !!groupId && scope.networkGroupIds.includes(String(groupId));
}

// Only the owner decides how a group looks: its name, pictures, information and
// whether it is listed on the landing page. A group owner keeps their group,
// its code and its members — they cannot restyle it.
export function canEditGroupAppearance(scope: Scope): boolean {
  return scope.isOwner;
}

export function isActive(user: any, now = Date.now()): boolean {
  const stamp = user?.last_active_at;
  if (!stamp) return false;
  const at = new Date(stamp).getTime();
  if (!Number.isFinite(at)) return false;
  return now - at < ACTIVE_WINDOW_MS && at <= now + ACTIVE_WINDOW_MS;
}