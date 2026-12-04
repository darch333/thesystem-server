// ── Every sign-up code, matched to its group on the server ──────────────────
//
// One pass over the members who arrived with a code and are not linked to that
// code's group. The code is matched exactly the way sign-up matches it — letters
// and digits only, so case and spaces are ignored — and only when it names
// exactly ONE group is the person linked to it.
//
// It never guesses and it never moves anybody:
//   • a person already in a group keeps it, even when their code says otherwise
//     (that is listed as a mismatch for the owner to look at);
//   • a code that names no group, or more than one, is left alone and listed;
//   • a person with no code anywhere in their records is left alone.
//
// Both passes (dry run and apply) return the same report: who moved, who did
// not and why, and the member count per group and per IB before and after.

import { codeKey, codesOfGroup } from "./codes.ts";

const str = (v: any) => (v === null || v === undefined ? "" : String(v));
const nameOf = (u: any) => u?.full_name || u?.email || "Member";

async function paged(svc: any, entity: string, sort = "-created_date", pages = 6): Promise<any[]> {
  const out: any[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < pages; i += 1) {
    const page = await svc.entities[entity]
      .filter({}, { sort, limit: 500, ...(cursor ? { cursor } : {}) })
      .catch(() => null);
    if (!page) break;
    const items = Array.isArray(page) ? page : (page?.items || []);
    out.push(...items);
    if (Array.isArray(page) || !page.has_more || !page.next_cursor) break;
    cursor = page.next_cursor;
  }
  return out;
}

export async function matchByCode(svc: any, opts: { apply?: boolean } = {}) {
  const [groups, requests, clientRequests] = await Promise.all([
    paged(svc, "Group", "created_date", 2),
    paged(svc, "MTAccessRequest", "-created_date", 4),
    paged(svc, "ClientRequest", "-created_date", 4),
  ]);
  // The member table is read the same way every other server read reads it.
  const rawUsers: any = await svc.entities.User.list().catch(() => []);
  const users = (Array.isArray(rawUsers) ? rawUsers : rawUsers?.items || []).filter((u: any) => !!u?.id);

  const groupById: Record<string, any> = {};
  for (const g of groups) if (g?.id) groupById[str(g.id)] = g;

  // Every group a code can point at, on the same key sign-up uses. A key held by
  // two groups is ambiguous and is never used to place anyone.
  const byKey = new Map<string, string[]>();
  for (const g of groups) {
    if (!g?.id) continue;
    // Its own code and every extra code added for it all point at the group.
    for (const entry of codesOfGroup(g)) {
      byKey.set(entry.key, [...(byKey.get(entry.key) || []), str(g.id)]);
    }
  }

  // The codes each member's own records carry.
  const codes = new Map<string, Set<string>>();
  const addCode = (uid: string, code: any) => {
    const key = codeKey(code);
    if (!uid || !key) return;
    const set = codes.get(uid) || new Set<string>();
    set.add(key);
    codes.set(uid, set);
  };
  for (const u of users) addCode(str(u?.id), u?.signup_code);
  for (const r of requests) addCode(str(r?.user_id), r?.access_code);

  // The groups a member's requests already point at (evidence of where they are).
  const requestGroups = new Map<string, string>();
  for (const r of requests) {
    if (r?.user_id && r?.group_id && groupById[str(r.group_id)] && !requestGroups.has(str(r.user_id))) {
      requestGroups.set(str(r.user_id), str(r.group_id));
    }
  }
  for (const r of clientRequests) {
    if (r?.user_id && r?.group_id && groupById[str(r.group_id)] && !requestGroups.has(str(r.user_id))) {
      requestGroups.set(str(r.user_id), str(r.group_id));
    }
  }

  const counts = () =>
    Object.fromEntries(groups.map((g) => [str(g.id), users.filter((u) => str(u.group_id) === str(g.id)).length]));
  const before = counts();

  const matched: any[] = [];
  const unresolved: any[] = [];
  const mismatches: any[] = [];
  const movedTo = new Map<string, string>(); // user id → group id

  for (const u of users) {
    const uid = str(u?.id);
    if (!uid) continue;
    const assigned = u?.group_id && groupById[str(u.group_id)] ? str(u.group_id) : null;

    const named = new Set<string>();
    const unknownKeys: string[] = [];
    for (const key of codes.get(uid) || []) {
      const hits = byKey.get(key) || [];
      if (hits.length === 1) named.add(hits[0]);
      else unknownKeys.push(key);
    }

    if (assigned) {
      // Already in a group: never moved. If their code names a different group,
      // the owner is told so they can look at it themselves.
      const elsewhere = [...named].filter((g) => g !== assigned);
      if (elsewhere.length) {
        mismatches.push({
          user_id: uid,
          name: nameOf(u),
          email: u.email || "",
          group_id: assigned,
          group_name: groupById[assigned]?.name || null,
          code_group_id: elsewhere[0],
          code_group_name: groupById[elsewhere[0]]?.name || null,
        });
      }
      continue;
    }

    if (named.size === 1) {
      const groupId = [...named][0];
      movedTo.set(uid, groupId);
      matched.push({
        user_id: uid,
        name: nameOf(u),
        email: u.email || "",
        group_id: groupId,
        group_name: groupById[groupId]?.name || null,
        code: groupById[groupId]?.code || "",
      });
      continue;
    }

    const reason =
      named.size > 1
        ? "their codes name more than one group"
        : unknownKeys.length
          ? "the code matches no group, or more than one"
          : "no sign-up code on record";
    if (!requestGroups.has(uid)) {
      unresolved.push({
        user_id: uid,
        name: nameOf(u),
        email: u.email || "",
        reason,
        codes: [...(codes.get(uid) || [])],
      });
    }
  }

  const applied: any[] = [];
  if (opts.apply) {
    for (const [uid, groupId] of movedTo) {
      const ok = await svc.entities.User.update(uid, { group_id: groupId }).then(() => true).catch(() => false);
      if (ok) applied.push({ user_id: uid, group_id: groupId });
    }
  }

  const after = opts.apply ? counts() : before;
  const groupRows = groups.map((g) => ({
    id: str(g.id),
    name: g.name || "Group",
    code: g.code || "",
    owner_user_id: g.admin_user || null,
    before: before[str(g.id)] || 0,
    after: after[str(g.id)] || 0,
  }));
  const ibMap = new Map<string, any>();
  for (const row of groupRows) {
    if (!row.owner_user_id) continue;
    const cur = ibMap.get(row.owner_user_id) || { user_id: row.owner_user_id, name: null, groups: 0, before: 0, after: 0 };
    cur.groups += 1;
    cur.before += row.before;
    cur.after += row.after;
    ibMap.set(row.owner_user_id, cur);
  }
  for (const row of ibMap.values()) {
    const u = users.find((x) => str(x.id) === row.user_id);
    row.name = u ? nameOf(u) : row.user_id;
  }

  return {
    applied: opts.apply === true,
    matched,
    applied_to: applied,
    mismatches,
    unresolved: unresolved.slice(0, 120),
    unresolved_count: unresolved.length,
    groups: groupRows,
    ibs: [...ibMap.values()],
    totals: { matched: matched.length, mismatched: mismatches.length, unresolved: unresolved.length },
  };
}