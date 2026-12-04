// ── The IB network, resolved once and read by every portal screen ───────────
//
// An IB sees their own clients: everyone sitting in a group they own, plus
// everyone in the groups of the sub IBs below them. Never upward, never
// sideways. The owner sees every group; an admin or a group lead sees only the
// groups they own — exactly the rule the rest of the app already applies.
//
// A client's group is resolved from existing data only, in this order:
//   1. the group assigned on their account (User.group_id), when that group
//      still exists;
//   2. the group named on one of their MT5 access requests;
//   3. the group their sign-up code belongs to (matched the same way sign-up
//      matches it — letters and digits only, case and spaces ignored);
//   4. the group on a client request they left behind.
// When those agree on exactly one group the link is settled — and, where the
// account carries no group at all, saved back onto the account by the repair
// pass. When they disagree, or name nothing, the person is left exactly as they
// are and listed in the report. Nothing here ever guesses.

import { resolveScope, ACTIVE_WINDOW_MS } from "../access/scope.ts";
import { ibRows, networkIdsFrom, ibsBelow, allGroups, allUsers } from "../access/ibnetwork.ts";
import { read } from "../db/read.ts";
import { codeKey, codesOfGroup } from "../groups/codes.ts";

export { ACTIVE_WINDOW_MS };

export const nameOf = (u: any) => u?.full_name || u?.email || "Member";
const str = (v: any) => (v === null || v === undefined ? "" : String(v));
const low = (v: any) => str(v).trim().toLowerCase();

// A capped, cursor-following read. Every list here is bounded: a portal screen
// must never be able to pull an unbounded table into a function — and every page
// of it is loud. A rate-limited read is retried, a failed one throws: a read that
// silently answered "no rows" is what made a real client list look empty.
async function paged(
  svc: any,
  entity: string,
  query: any,
  sort = "-created_date",
  pages = 2,
): Promise<any[]> {
  const out: any[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < pages; i += 1) {
    const options = { sort, limit: 500, ...(cursor ? { cursor } : {}) };
    const page: any = await read(() => svc.entities[entity].filter(query, options), { label: `The ${entity} list` });
    const items = Array.isArray(page) ? page : (page?.items || []);
    out.push(...items);
    if (Array.isArray(page) || !page?.has_more || !page?.next_cursor) break;
    cursor = page.next_cursor;
  }
  return out;
}

export { allUsers };

// The masked account tail — the most any screen outside Client Requests shows.
export const maskedLogin = (login: any) => {
  const digits = str(login).replace(/[^0-9]/g, "");
  return digits.length >= 4 ? `••••${digits.slice(-4)}` : "";
};

// ── The one rule for "this client is MINE" ──────────────────────────────────
//
// Used by the IB portal, the board behind every stat, Admin Control and the
// client lists, so the same person is counted the same way everywhere:
//
//   • a join row naming another IB holder puts the client in THAT IB's list —
//     the join row is the IB link and the account's group is the group link;
//   • a join row naming the viewer makes the client theirs, wherever they sit;
//   • otherwise the client is theirs when they sit in a group the viewer owns,
//     or signed up with one of the viewer's own group codes.
//
// Pure: ids only, no reads, no side effects.
export function clientIsDirect(c: any, viewerId: string, ownGroupIds: Set<string>): boolean {
  const me = String(viewerId || "");
  if (!me) return false;
  const holder = c?.attributed_ib ? String(c.attributed_ib) : "";
  if (holder && holder !== me) return false;
  if (holder === me) return true;
  return ownGroupIds.has(String(c?.group_id || "")) || ownGroupIds.has(String(c?.code_group_id || ""));
}

export interface IbNetwork {
  ok: boolean;
  error?: string;
  status?: number;
  scope: any;
  isOwner: boolean;
  isAdmin: boolean;
  isIb: boolean;
  /** Reads the whole platform: the owner, and every admin. */
  seesAll: boolean;
  ibIds: string[];
  groups: any[];
  groupIds: string[];
  clients: any[];
  /** The whole roster this caller may read: every IB for staff, their own line for an IB. */
  subIbs: any[];
  /** The caller's OWN line: everyone below them by the parent link, at every depth. */
  mySubIbs: any[];
  unresolved: any[];
  repairable: any[];
  ownerless: any[];
  /** Clients in no group, or in a group with no owner — the group-code step. */
  needsCode: any[];
  users: any[];
  usersById: Record<string, any>;
  groupById: Record<string, any>;
}

const denied = (status: number, error: string): IbNetwork => ({
  ok: false,
  error,
  status,
  scope: null,
  isOwner: false,
  isAdmin: false,
  isIb: false,
  seesAll: false,
  ibIds: [],
  groups: [],
  groupIds: [],
  clients: [],
  subIbs: [],
  mySubIbs: [],
  unresolved: [],
  repairable: [],
  ownerless: [],
  needsCode: [],
  users: [],
  usersById: {},
  groupById: {},
});

// The caller's network. A plain member is refused outright: they have no portal.
export async function resolveIbNetwork(svc: any, user: any): Promise<IbNetwork> {
  if (!user?.id) return denied(401, "Unauthorised");
  const scope = await resolveScope(svc, user);
  if (scope.kind === "member") return denied(403, "This portal is for IB partners and administrators.");

  const [rows, users, groups, requests, clientRequests] = await Promise.all([
    ibRows(svc),
    allUsers(svc),
    allGroups(svc),
    paged(svc, "MTAccessRequest", {}, "-created_date"),
    paged(svc, "ClientRequest", {}, "-created_date"),
  ]);

  const self = String(user.id);
  // Everyone below the caller, however they got there. An admin who marked IBs
  // is the head of their own line just as an IB is: their IBs and those IBs'
  // groups belong in their portal. The owner reads every group anyway.
  const ibIds = networkIdsFrom(rows, self);
  const groupById: Record<string, any> = {};
  for (const g of groups) groupById[String(g.id)] = g;

  // The owner reads every group; everyone else reads the groups their network
  // owns. There is no route that hands one IB another IB's groups.
  const mine = scope.seesAll
    ? groups
    : groups.filter((g: any) => ibIds.includes(String(g.admin_user || "")));
  const groupIds = mine.map((g: any) => String(g.id));
  const usersById: Record<string, any> = {};
  for (const u of users) usersById[String(u.id)] = u;

  // Every group a sign-up code can point at, on the same letters-and-digits key
  // the sign-up path uses. Codes are never matched loosely.
  const byCode = new Map<string, string>();
  for (const g of groups) {
    // A group answers to its own code and to every extra code added for it.
    for (const entry of codesOfGroup(g)) {
      if (!byCode.has(entry.key)) byCode.set(entry.key, String(g.id));
    }
  }

  // The candidate groups each person's own records name.
  const candidates = new Map<string, Set<string>>();
  const note = (uid: string, gid: string) => {
    if (!uid || !gid) return;
    const set = candidates.get(uid) || new Set<string>();
    set.add(gid);
    candidates.set(uid, set);
  };
  const newestRequest: Record<string, any> = {};
  // The request that actually carries an account number, when the newest one
  // does not — a replacement application never blanks the one before it.
  const accountRequest: Record<string, any> = {};
  for (const r of requests) {
    if (!r?.user_id) continue;
    if (!newestRequest[r.user_id]) newestRequest[r.user_id] = r;
    if (!accountRequest[r.user_id] && str(r.mt5_login)) accountRequest[r.user_id] = r;
    if (r.group_id && groupById[String(r.group_id)]) note(String(r.user_id), String(r.group_id));
    else if (r.access_code) {
      const gid = byCode.get(codeKey(r.access_code));
      if (gid) note(String(r.user_id), gid);
    }
  }
  for (const r of clientRequests) {
    if (r?.user_id && r?.group_id && groupById[String(r.group_id)]) note(String(r.user_id), String(r.group_id));
  }

  // The join row each person left behind, so a detail the application row is
  // missing can still be read from the request that carried it.
  const joinByUser: Record<string, any> = {};
  for (const r of clientRequests) {
    if (!r?.user_id) continue;
    if (!joinByUser[r.user_id]) joinByUser[r.user_id] = r;
  }
  // The IB link only stands while the join was not declined. A client an IB
  // declined is not theirs: they fall back to the owner of the group they sit
  // in, and the declined row stays on the record untouched.
  const attribByUser: Record<string, any> = {};
  for (const r of clientRequests) {
    if (!r?.user_id || !r?.ib_user_id) continue;
    if (str(r.status) === 'declined') continue;
    if (!attribByUser[r.user_id]) attribByUser[r.user_id] = r;
  }

  // The group a client's own sign-up code belongs to — the code they typed,
  // matched on the letters-and-digits key sign-up itself uses. This is how
  // "signed up under my code" is known, and it does not change when the client
  // is later moved into another group.
  const codeGroupOf = (u: any) => {
    const code = str(u?.signup_code) || str(u?.access_code);
    return code ? byCode.get(codeKey(code)) || null : null;
  };

  const unresolved: any[] = [];
  const repairable: any[] = [];
  const clients: any[] = [];

  for (const u of users) {
    const uid = String(u.id);
    // The IB accounts themselves are not their own clients: they are the
    // network. Counting them as clients would double every number on screen.
    const isNetworkIb = ibIds.includes(uid);
    const assigned = u.group_id && groupById[String(u.group_id)] ? String(u.group_id) : null;
    const named = new Set(candidates.get(uid) || []);
    if (u.group_id && !assigned) {
      // The account points at a group that no longer exists: that is a missing
      // link, not an assignment. Its own records decide below.
      named.delete(String(u.group_id));
    }

    let groupId = assigned;
    let reason: string | null = null;
    if (!groupId) {
      if (named.size === 1) groupId = [...named][0];
      else if (named.size > 1) reason = "more than one group";
      else reason = "no group";
    }

    const fixable = !assigned && named.size === 1;
    const inNetwork = !!groupId && groupIds.includes(groupId);

    if (uid !== self && fixable && inNetwork) {
      repairable.push({
        user_id: uid,
        name: nameOf(u),
        email: u.email || "",
        group_id: groupId,
        group_name: groupById[groupId]?.name || null,
        had_group: u.group_id || null,
      });
    }
    // Anyone the caller could plausibly own but whose records do not settle it
    // is listed, never assigned. A person whose records name no group at all is
    // unattributable: the owner sees them in their own report, and no IB is
    // shown a stranger's name.
    if (!groupId && !isNetworkIb) {
      const names = [...named].map((g) => groupById[g]?.name || g);
      const touchesMe = [...named].some((g) => groupIds.includes(g));
      if (scope.seesAll || (named.size > 0 && touchesMe)) {
        unresolved.push({
          user_id: uid,
          name: nameOf(u),
          email: u.email || "",
          reason: reason || "no group",
          groups: names,
        });
      }
    }
    // The two links are separate fields, and this is where that matters: the
    // join row an IB is named on (ClientRequest.ib_user_id) is the IB link, and
    // the account's group (User.group_id) is only the group link. A client whose
    // join row names this caller is theirs even when their group belongs to
    // somebody else — that is exactly how an IB's client can sit in the PCFX
    // group and still count in their own portal, not in the owner's.
    const join = joinByUser[uid] || null;
    const attrib = attribByUser[uid] || null;
    const attributedToMe = !!(attrib?.ib_user_id && String(attrib.ib_user_id) === self);
    // The join row only settles attribution when it names someone who really
    // holds IB status. A row written before a group had an owner names the app
    // owner, and that must never take a client away from the IB who later took
    // the group on — for them the group rule below still decides.
    const holderIb = attrib?.ib_user_id && ibIds.includes(String(attrib.ib_user_id)) ? String(attrib.ib_user_id) : null;
    if (isNetworkIb || (!inNetwork && !attributedToMe)) continue;

    const req = newestRequest[uid] || null;
    const held = accountRequest[uid] || null;
    const group = groupById[groupId] || null;
    // The account the client applied with — read from their application first,
    // then from the join row that carried the same details.
    // The client's own record is read LAST as well: every save writes it first,
    // so a detail that lives only there still reaches every screen.
    const pick = (key: string) => str(req?.[key]) || str(held?.[key]) || str(join?.[key]) || str(u?.[key]);
    // Online means a heartbeat inside the same five-minute window every other
    // screen uses — one rule, so the counts agree.
    const seenAt = Date.parse(str(u.last_active_at));
    const online = Number.isFinite(seenAt) && Date.now() - seenAt < ACTIVE_WINDOW_MS && seenAt <= Date.now() + ACTIVE_WINDOW_MS;
    clients.push({
      user_id: uid,
      name: nameOf(u),
      email: u.email || "",
      group_id: groupId,
      group_name: group?.name || null,
      group_code: group?.code || "",
      group_owner: group?.admin_user || null,
      group_owner_name: group?.admin_user ? nameOf(usersById[String(group.admin_user)]) : null,
      // The IB their join row names — the IB link, carried beside the group link
      // so a board can tell whose client a person is without another read.
      attributed_ib: holderIb,
      // The live account the client applied with, with everything that belongs
      // beside it — the same details Client Requests shows.
      mt5_login: pick("mt5_login"),
      mt5_server: pick("mt5_server"),
      phone: pick("phone"),
      account_name: pick("account_name") || str(req?.name) || str(join?.name) || nameOf(u),
      access_code: pick("access_code"),
      // The group this client's own sign-up code belongs to, so "signed up under
      // my code" is known from the record rather than guessed from their group.
      code_group_id: codeGroupOf(u),
      // The "details needed" mark, so an IB sees at a glance which client to
      // chase. A mark only: it changes no group, role or approval.
      details_needed: u?.details_needed === true,
      details_missing: Array.isArray(u?.details_missing) ? u.details_missing : [],
      access_status: str(req?.status) || "none",
      // True while this client's group has no owner: they still have to enter a
      // group code. A mark only — it changes no group, role or approval.
      group_code_needed: !group?.admin_user,
      joined_at: u.created_date || null,
      online,
      active: online,
      role: u.role || "user",
      repaired: fixable && !assigned,
    });
  }

  // The IBs on this portal's list. The owner's list is every IB on the
  // platform — nobody's portal is left blank because someone else marked them —
  // and everybody else sees EVERY IB they hold beneath them, at every level: the
  // ones they marked themselves and the ones those IBs marked in turn. It is the
  // same set the dashboard card counts and the tree draws, so the three can never
  // disagree, and nobody's own sub IB can sit invisible one level down.
  const rowByUser = new Map<string, any>(rows.map((r: any) => [String(r.user_id), r]));
  const below = scope.seesAll
    ? rows.map((r: any) => ({
        user_id: String(r.user_id),
        parent_user_id: r.parent_user_id ? String(r.parent_user_id) : null,
        depth: 0,
        direct: false,
      }))
    : ibsBelow(rows, self);
  const shape = (b: IbBelow) => {
    const r = rowByUser.get(String(b.user_id)) || {};
    return {
      user_id: String(b.user_id),
      name: nameOf(usersById[String(b.user_id)]),
      email: usersById[String(b.user_id)]?.email || "",
      marked_at: r.marked_at || null,
      marked_by_name: r.marked_by_name || null,
      parent_kind: r.parent_kind || null,
      // Who holds them, and how far down they sit — "directly under you" or
      // "under <IB>", so the list reads as the chain it really is.
      parent_user_id: b.parent_user_id,
      parent_name: b.parent_user_id && usersById[b.parent_user_id] ? nameOf(usersById[b.parent_user_id]) : null,
      depth: b.depth,
      direct: b.direct,
    };
  };
  const subIbs = below.filter((b) => Boolean(usersById[String(b.user_id)])).map(shape);
  // The caller's OWN line: everyone below them by the parent link, at every
  // depth, and never the platform's whole roster. This is what "my sub IBs"
  // means on the dashboard, in the Clients filter and in the Mine tree — for
  // the owner exactly as for an IB. The full roster above stays for the
  // owner-only audit screens.
  const mySubIbs = ibsBelow(rows, self)
    .filter((b) => Boolean(usersById[String(b.user_id)]))
    .map(shape);

  // A group with no owner belongs to nobody: reported, never assigned here.
  const ownerless = groups
    .filter((g: any) => !g.admin_user)
    .map((g: any) => ({ id: String(g.id), name: g.name || "Group", code: g.code || "" }));

  // ── Who still has to enter a group code ───────────────────────────────────
  // A client in no group at all, or in a group whose owner has gone, is asked for
  // their group code on their next open — so their tag is listed here for the
  // callers that chase them. Scoped to the caller's own network; the owner sees
  // every client. Staff (admins, IBs) are never part of it.
  const needsCode = users
    .filter((u: any) => {
      const uid = String(u.id);
      if (uid === self || u.role === "admin" || u.role === "ib") return false;
      if (ibIds.includes(uid)) return false;
      const gid = u.group_id && groupById[String(u.group_id)] ? String(u.group_id) : null;
      const g = gid ? groupById[gid] : null;
      if (g && g.admin_user) return false;
      if (scope.seesAll) return true;
      return !!gid && groupIds.includes(gid);
    })
    .map((u: any) => {
      const gid = u.group_id && groupById[String(u.group_id)] ? String(u.group_id) : null;
      const g = gid ? groupById[gid] : null;
      return {
        user_id: String(u.id),
        name: nameOf(u),
        email: u.email || "",
        group_id: gid,
        group_name: g?.name || null,
        reason: g ? "no_owner" : "no_group",
      };
    });

  return {
    ok: true,
    scope,
    isOwner: scope.isOwner,
    isAdmin: scope.isAdmin,
    isIb: scope.isIb,
    seesAll: !!scope.seesAll,
    ibIds,
    // Only live groups are ever listed: a group switched off is archived, and an
    // archived group stays in the data (its codes still resolve) but is not shown
    // anywhere. The code route a switched-off group's code points at still works.
    groups: mine
      .filter((g: any) => g.active !== false)
      .map((g: any) => ({
        id: String(g.id),
        name: g.name || "Group",
        code: g.code || "",
        code_key: g.code_key || "",
        extra_codes: Array.isArray(g.extra_codes) ? g.extra_codes : [],
        active: g.active !== false,
        owner_user_id: g.admin_user || null,
        owner_name: g.admin_user ? nameOf(usersById[String(g.admin_user)]) : null,
        landing_listed: g.landing_listed !== false,
        created_date: g.created_date || null,
      })),
    /** The groups the caller owns — the Mine tab's own list. */
    mine_group_ids: groups
      .filter((g: any) => g.admin_user && String(g.admin_user) === self)
      .map((g: any) => String(g.id)),
    /** The clients that are the caller's own, by the one rule above. */
    mine_client_ids: clients
      .filter((c: any) =>
        clientIsDirect(
          c,
          self,
          new Set(
            groups
              .filter((g: any) => g.admin_user && String(g.admin_user) === self)
              .map((g: any) => String(g.id)),
          ),
        ),
      )
      .map((c: any) => String(c.user_id)),
    groupIds,
    clients,
    subIbs,
    mySubIbs,
    unresolved,
    repairable,
    ownerless,
    needsCode,
    users,
    usersById,
    groupById,
  };
}

// Is this member one of the caller's clients? The one test every results read
// is gated by — a client of another IB, an IB, a stranger and an admin are all
// refused by it.
export function clientOf(net: IbNetwork, userId: string | null | undefined): any | null {
  if (!userId) return null;
  return net.clients.find((c) => c.user_id === String(userId)) || null;
}