// ── The IB tree ─────────────────────────────────────────────────────────────
//
// The tree is built from WHO IS ATTRIBUTED TO WHOM, and from nothing else:
//
//   • the IB link — the parent line on an IB row (IbProfile.parent_user_id),
//     which is what makes one person another's sub IB;
//   • the client link — the one membership rule the whole portal uses
//     (clientIsDirect in network.ts): a client whose join row names a person is
//     theirs, wherever they sit; otherwise they are theirs when they sit in a
//     group that person owns or signed up with one of its codes.
//
// It is never built from the platform's list of groups, and never from "who
// owns which group" on its own — a group owned by somebody else can never put
// its clients in this person's tree.
//
// Two scopes:
//   mine — the caller at the top, their own clients as one branch, then each of
//          their sub IBs with their clients beneath, then any sub IB under a sub
//          IB nested below. Nobody else's branch can appear.
//   all  — the whole board, for the Everyone's tab only: every IB (nesting by
//          the parent line), every group and every client, each client under the
//          one person it is attributed to.

import { ibsBelow } from "../access/ibnetwork.ts";
import { clientIsDirect } from "./network.ts";

const str = (v: any) => (v === null || v === undefined ? "" : String(v));
const nameOf = (u: any) => u?.full_name || u?.email || "Member";
const MAX_CLIENTS_PER_GROUP = 40;

export type TreeScope = "mine" | "all";

export interface TreeNode {
  id: string;
  kind: "ib" | "ownerless";
  user_id: string;
  name: string;
  email: string;
  marked_at: string | null;
  marked_by_name: string | null;
  parent_kind: string | null;
  groups: any[];
  clients_direct: number;
  clients_total: number;
  groups_total: number;
  sub_ibs: number;
  children: TreeNode[];
}

// How a client's account reads — the same four states every screen shows, taken
// from the one stored verdict where the row carries it, never guessed here.
function connectionOf(c: any) {
  const given = str(c?.connection);
  if (given) return given;
  return str(c?.mt5_login) && str(c?.mt5_login) !== "Not provided" ? "unknown" : "not_provided";
}

export function clientNode(c: any, states?: Record<string, any>) {
  const state = states?.[str(c?.user_id)] || null;
  return {
    user_id: str(c?.user_id),
    name: c?.name || "Client",
    email: c?.email || "",
    phone: c?.phone || "",
    mt5_login: str(c?.mt5_login),
    mt5_server: str(c?.mt5_server),
    account_name: str(c?.account_name),
    group_id: str(c?.group_id),
    group_name: c?.group_name || null,
    group_code: c?.group_code || "",
    online: c?.online === true,
    connection: connectionOf(c),
    connection_label: c?.connection_label || "",
    connection_reason: c?.connection_reason || "",
    profit_all: state && state.profit_all != null ? Number(state.profit_all) : null,
    profit_status: state ? str(state.status) || "none" : "none",
    positions: state ? Number(state.positions) || 0 : 0,
  };
}

// The groups one person OWNS — the group half of the membership rule.
export function ownGroupIdsOf(groups: any[], userId: string): Set<string> {
  const me = str(userId);
  if (!me) return new Set();
  return new Set(
    (groups || [])
      .filter((g: any) => str(g.owner_user_id || g.admin_user) === me)
      .map((g: any) => str(g.id)),
  );
}

// One person's own clients, by the portal's single membership rule.
export function clientsOfPerson(clients: any[], groups: any[], userId: string): any[] {
  const me = str(userId);
  if (!me) return [];
  const own = ownGroupIdsOf(groups, me);
  return (clients || []).filter((c: any) => clientIsDirect(c, me, own));
}

// The totals line: direct N, my sub IBs' clients M, total N+M — counted from the
// same functions the tree draws, so the number above a tree can never disagree
// with the boxes inside it.
export function treeTotals(args: {
  rows: any[];
  groups: any[];
  clients: any[];
  viewerId: string;
}) {
  const me = str(args.viewerId);
  const below = ibsBelow((args.rows || []) as any, me);
  const direct = clientsOfPerson(args.clients, args.groups, me).length;
  const subClients = below.reduce(
    (sum, b) => sum + clientsOfPerson(args.clients, args.groups, b.user_id).length,
    0,
  );
  return {
    direct,
    sub_clients: subClients,
    total: direct + subClients,
    sub_ibs: below.length,
    sub_ib_ids: below.map((b) => str(b.user_id)),
  };
}

export function buildTree(args: {
  rows: any[];
  viewerId: string;
  isOwner: boolean;
  scope?: TreeScope;
  groups: any[];
  clients: any[];
  usersById: Record<string, any>;
  states?: Record<string, any>;
}): TreeNode[] {
  const { rows, viewerId, groups, clients, usersById } = args;
  const scope: TreeScope = args.scope === "all" ? "all" : "mine";
  const isOwner = args.isOwner === true;
  const byId = new Map<string, any>(rows.map((r) => [str(r.user_id), r]));

  const childrenOf = new Map<string, string[]>();
  for (const r of rows) {
    const parent = str(r.parent_user_id);
    const list = childrenOf.get(parent) || [];
    list.push(str(r.user_id));
    childrenOf.set(parent, list);
  }

  // Only the Everyone's tree hangs every unattached IB under the viewer: those
  // are the IBs nobody holds as a sub IB, and they belong to the whole board,
  // never to somebody's own line.
  const topLevelIbs =
    scope === "all"
      ? [...new Set(rows.map((r) => str(r.user_id)))].filter(
          (id) => id && !byId.has(str(byId.get(id)?.parent_user_id)),
        )
      : [];

  // One group branch for the Everyone's tree: the group, then the clients in it
  // that are THIS person's by the rule — a client attributed to another IB is
  // drawn under that IB and nowhere else.
  const groupNode = (g: any, personId: string) => {
    const own = ownGroupIdsOf(groups, personId);
    const members = clients.filter(
      (c) => str(c.group_id) === str(g.id) && clientIsDirect(c, personId, own),
    );
    return {
      id: str(g.id),
      name: g.name || "Group",
      code: g.code || "",
      extra_codes: Array.isArray(g.extra_codes) ? g.extra_codes : [],
      active: g.active !== false,
      owner_name: g.owner_name || null,
      ownerless: !g.owner_user_id,
      members: members.length,
      truncated: members.length > MAX_CLIENTS_PER_GROUP,
      clients: members.slice(0, MAX_CLIENTS_PER_GROUP).map((c) => clientNode(c, args.states)),
    };
  };

  // One branch holding a person's own clients, whatever group they sit in —
  // what the Mine tree shows for the viewer and for each sub IB.
  const clientBranch = (personId: string, label: string, members: any[]) => ({
    id: `clients:${personId}`,
    name: label,
    code: "",
    extra_codes: [],
    active: true,
    owner_name: null,
    ownerless: false,
    members: members.length,
    truncated: members.length > MAX_CLIENTS_PER_GROUP,
    clients: members.slice(0, MAX_CLIENTS_PER_GROUP).map((c) => clientNode(c, args.states)),
  });

  const build = (userId: string, seen: Set<string>): TreeNode | null => {
    if (seen.has(userId) || !userId) return null;
    const next = new Set(seen);
    next.add(userId);

    const row = byId.get(userId) || null;
    const name = nameOf(usersById[userId]);
    const own = groups.filter((g) => str(g.owner_user_id || g.admin_user) === userId);
    // This person's clients, by the portal's one membership rule.
    const direct = clientsOfPerson(clients, groups, userId);
    const directIds = new Set(direct.map((c) => str(c.user_id)));
    const ownIds = new Set(own.map((g) => str(g.id)));
    const inOtherGroup = direct.filter((c) => !ownIds.has(str(c.group_id)));
    // The IBs this person holds, by the parent line — and, for the whole board
    // only, the unattached ones on the root box.
    const kidIds =
      scope === "all" && isOwner && userId === str(viewerId)
        ? [...new Set([...(childrenOf.get(userId) || []), ...topLevelIbs])]
        : childrenOf.get(userId) || [];
    const kids = kidIds
      .filter((id) => id !== userId)
      .map((id) => build(id, next))
      .filter(Boolean) as TreeNode[];

    const branches =
      scope === "mine"
        ? [
            clientBranch(
              userId,
              userId === str(viewerId) ? "My clients" : `${name}'s clients`,
              direct,
            ),
          ]
        : [
            ...own.map((g) => groupNode(g, userId)),
            ...(inOtherGroup.length
              ? [
                  {
                    id: `attributed:${userId}`,
                    name: "Clients in another group",
                    code: "",
                    extra_codes: [],
                    active: true,
                    owner_name: null,
                    ownerless: false,
                    members: inOtherGroup.length,
                    truncated: inOtherGroup.length > MAX_CLIENTS_PER_GROUP,
                    clients: inOtherGroup
                      .slice(0, MAX_CLIENTS_PER_GROUP)
                      .map((c) => clientNode(c, args.states)),
                  },
                ]
              : []),
          ];

    return {
      id: `ib:${userId}`,
      kind: "ib",
      user_id: userId,
      name,
      email: usersById[userId]?.email || "",
      marked_at: row?.marked_at || null,
      marked_by_name: row?.marked_by_name || null,
      parent_kind: row?.parent_kind || null,
      groups: branches,
      clients_direct: directIds.size,
      clients_total: direct.length + kids.reduce((s, k) => s + k.clients_total, 0),
      groups_total: own.length + kids.reduce((s, k) => s + k.groups_total, 0),
      sub_ibs: kids.length,
      children: kids,
    };
  };

  // The first box is ALWAYS the person reading the tree.
  const built = [str(viewerId)]
    .map((id) => build(id, new Set()))
    .filter(Boolean) as TreeNode[];

  // Groups with no owner belong to nobody, so only the whole board carries them.
  if (scope === "all" && isOwner && built[0]) {
    const orphanKeys = new Set(built[0].children.map((c) => c.user_id));
    const nodes = groups
      .filter((g: any) => !g.owner_user_id && !g.admin_user && !orphanKeys.has(str(g.id)))
      .map((g: any) => groupNode(g, ""));
    if (nodes.length) {
      const branch: TreeNode = {
        id: "ownerless",
        kind: "ownerless",
        user_id: "",
        name: "No group owner",
        email: "",
        marked_at: null,
        marked_by_name: null,
        parent_kind: null,
        groups: nodes,
        clients_direct: nodes.reduce((s, g) => s + g.members, 0),
        clients_total: nodes.reduce((s, g) => s + g.members, 0),
        groups_total: nodes.length,
        sub_ibs: 0,
        children: [],
      };
      built[0].children.push(branch);
      built[0].clients_total += branch.clients_total;
      built[0].groups_total += branch.groups_total;
      built[0].sub_ibs = built[0].children.length;
    }
  }

  return built;
}