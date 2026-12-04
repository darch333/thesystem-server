// ── The IB network ──────────────────────────────────────────────────────────
//
// An IB is a member marked as one: through the app role 'ib', or through an
// active IB row written by an admin or a parent IB. They hold no admin rights.
// Each IB sits under exactly one parent — whoever marked them, or the IB that
// created them as a sub IB — and that single parent line is the whole shape of
// what they may see:
//
//   * an IB sees their own network: themselves, every sub IB below them, and
//     the members in the groups those people own.
//   * an IB never sees upward. A sub IB's client list never contains their
//     parent's other clients, and an admin or the owner is never visible to an
//     IB at all.
//
// Loops are impossible by construction here: a mark is refused when the person
// being marked is already an ancestor of the person marking them, and the
// downward walk carries a visited set so a row written by hand can never spin.
//
// Every read here is loud. A rate-limited read is retried, and a read that still
// fails throws — it never becomes "no IB rows", which is what silently emptied
// an IB's portal and, worse, made a real IB resolve as a plain member.
//
// Everything in this file reads and returns ids and counts only. It never
// returns a password, token, session or full login.

import { isOwnerId } from "./owner.ts";
import { read, once, cached, forget, forgetShared } from "../db/read.ts";

export const IB_ROLE = "ib";

export interface IbRow {
  id: string;
  user_id: string;
  parent_user_id: string | null;
  parent_kind: string | null;
  status: string;
  marked_by: string | null;
  marked_by_name: string | null;
  marked_at: string | null;
}

const rowsOf = (page: any): any[] => {
  const list = Array.isArray(page) ? page : page?.items || [];
  return Array.isArray(list) ? list.filter(Boolean) : [];
};

// ── The three lists every portal screen needs, read once per invocation ─────
// Each of the three is read once per invocation AND shared for 60 seconds
// across invocations, so several people opening their portal at the same moment
// pay for the group list, the IB roster and the member list once between them.
export function ibRows(svc: any): Promise<IbRow[]> {
  return once(svc, "ib:rows", () =>
    cached("ib:rows", async () => {
      const page = await read(
        () => svc.entities.IbProfile.filter({ status: "active" }, { limit: 1000 }),
        { label: "The IB list" },
      );
      return rowsOf(page).filter((r: any) => !!r?.user_id) as IbRow[];
    }),
  );
}

export function allGroups(svc: any): Promise<any[]> {
  return once(svc, "ib:groups", () =>
    cached("ib:groups", async () => {
      const page = await read(() => svc.entities.Group.filter({}, { limit: 500 }), { label: "The group list" });
      return rowsOf(page);
    }),
  );
}

export function allUsers(svc: any): Promise<any[]> {
  return once(svc, "ib:users", () =>
    cached("ib:users", async () => {
      const page = await read(() => svc.entities.User.list(), { label: "The member list" });
      return rowsOf(page).filter((u: any) => !!u?.id);
    }),
  );
}

export async function ibProfileOf(svc: any, userId: string | null | undefined): Promise<IbRow | null> {
  if (!userId) return null;
  const page = await read(
    () => svc.entities.IbProfile.filter({ user_id: String(userId), status: "active" }, { limit: 1 }),
    { label: "IB status" },
  );
  return rowsOf(page)[0] || null;
}

const childrenOf = (rows: IbRow[], parentId: string) =>
  rows.filter((r) => String(r.parent_user_id || "") === parentId);

// ── Everyone below one IB, at every level ───────────────────────────────────
// The list a portal shows, the tree it draws and the number the dashboard card
// prints must be the same set of people: every IB held beneath this one, however
// deep — the ones they marked and the ones those IBs marked.
export interface IbBelow {
  user_id: string;
  parent_user_id: string | null;
  depth: number;
  direct: boolean;
}

export function ibsBelow(rows: IbRow[], viewerId: string): IbBelow[] {
  const out: IbBelow[] = [];
  const seen = new Set<string>([String(viewerId)]);
  const walk = (id: string, depth: number) => {
    for (const child of childrenOf(rows, id)) {
      const childId = String(child.user_id);
      if (seen.has(childId)) continue;
      seen.add(childId);
      out.push({
        user_id: childId,
        parent_user_id: child.parent_user_id ? String(child.parent_user_id) : null,
        depth,
        direct: depth === 1,
      });
      walk(childId, depth + 1);
    }
  };
  walk(String(viewerId), 1);
  return out;
}

// A mark or an unmark is visible on the very next read, not on the next minute:
// the IB roster and the member list are held for 60 seconds, so the write drops
// them itself. Without this a freshly marked sub IB stayed invisible to the IB
// who marked them until the cache happened to expire.
export function clearIbCache(svc: any) {
  forget(svc, "ib:");
  forgetShared("ib:");
}

// Everyone below this IB, however deep. Visited set: a cycle can never loop.
export function ibDescendantIds(rows: IbRow[], userId: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>([String(userId)]);
  const queue = [String(userId)];
  while (queue.length) {
    const current = queue.shift() as string;
    for (const child of childrenOf(rows, current)) {
      const id = String(child.user_id);
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(id);
      queue.push(id);
    }
  }
  return out;
}

// Everyone above this IB, nearest first. Used only to refuse a loop.
export function ibAncestorIds(rows: IbRow[], userId: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>([String(userId)]);
  let current = rows.find((r) => String(r.user_id) === String(userId))?.parent_user_id || null;
  while (current && !seen.has(String(current))) {
    const id = String(current);
    seen.add(id);
    out.push(id);
    current = rows.find((r) => String(r.user_id) === id)?.parent_user_id || null;
  }
  return out;
}

// The IB and everyone below them — the ids whose groups make up their network.
export function networkIdsFrom(rows: IbRow[], userId: string): string[] {
  return [String(userId), ...ibDescendantIds(rows, userId)];
}

// The groups owned by those ids. Nothing else is ever in an IB's network.
// Filtered from the one group list already read for this invocation.
export async function groupsOwnedBy(svc: any, userIds: string[]): Promise<any[]> {
  if (!userIds.length) return [];
  const groups = await allGroups(svc);
  const ids = new Set(userIds.map(String));
  return groups.filter((g: any) => ids.has(String(g.admin_user || "")));
}

export async function ibSummary(svc: any, rows: IbRow[], ibUserId: string) {
  const network = networkIdsFrom(rows, ibUserId);
  const groups = await groupsOwnedBy(svc, network);
  const clients = await clientsInGroups(svc, network, groups);
  return {
    sub_ibs: network.length - 1,
    groups: groups.length,
    clients: clients,
    group_names: groups.map((g: any) => g.name),
  };
}

// How many members sit in the given groups, counted from the members' own
// records — one read, no per-group round trip.
export async function clientsInGroups(svc: any, userIds: string[], groups: any[]): Promise<number> {
  const groupIds = new Set(groups.map((g: any) => String(g.id)));
  if (!groupIds.size) return 0;
  const [users, requests] = await Promise.all([
    allUsers(svc),
    read(
      () => svc.entities.MTAccessRequest.filter({ group_id: { $in: [...groupIds] } }, { sort: "-created_date", limit: 1000 }),
      { label: "The access requests" },
    ),
  ]);
  const fromRequests: Record<string, string> = {};
  for (const r of rowsOf(requests)) {
    if (r?.user_id && r?.group_id && !fromRequests[r.user_id]) fromRequests[r.user_id] = r.group_id;
  }
  const seen = new Set<string>();
  for (const u of users) {
    const gid = u.group_id || fromRequests[u.id];
    if (gid && groupIds.has(String(gid))) seen.add(String(u.id));
  }
  return seen.size;
}

// ── Who may mark whom ───────────────────────────────────────────────────────

export interface MarkCheck {
  ok: boolean;
  error: string | null;
  parentUserId: string | null;
  parentKind: "owner" | "admin" | "ib";
}

export async function checkMark(svc: any, actor: any, target: any): Promise<MarkCheck> {
  const fail = (error: string): MarkCheck => ({ ok: false, error, parentUserId: null, parentKind: "admin" });
  if (!actor?.id || !target?.id) return fail("That member could not be found.");
  if (isOwnerId(target.id)) return fail("The owner can never be marked as an IB.");
  if (String(actor.id) === String(target.id)) return fail("You cannot mark yourself as an IB.");

  const rows = await ibRows(svc);
  if (rows.some((r) => String(r.user_id) === String(target.id))) {
    return fail("That person is already an IB.");
  }
  if (ibAncestorIds(rows, String(actor.id)).includes(String(target.id))) {
    return fail("That person is above you in the IB tree, so they cannot become your sub IB.");
  }
  if (target.role === "admin") {
    const admins = await adminCount(svc);
    if (admins <= 1) return fail("The last remaining admin can never be marked as an IB.");
  }

  const actorIsOwner = isOwnerId(actor.id);
  const actorIsIb = !actorIsOwner && rows.some((r) => String(r.user_id) === String(actor.id));
  if (!actorIsOwner && actor.role !== "admin" && !actorIsIb) {
    return fail("Only an admin, the owner or an IB may mark an IB.");
  }

  return {
    ok: true,
    error: null,
    parentUserId: String(actor.id),
    parentKind: actorIsOwner ? "owner" : actorIsIb ? "ib" : "admin",
  };
}

export async function adminCount(svc: any): Promise<number> {
  const users = await allUsers(svc);
  return users.filter((u: any) => u?.role === "admin").length;
}