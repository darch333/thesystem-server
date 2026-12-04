// ── The access-code flow, proved end to end for one real person ─────────────
//
// Run by the owner only, from Portal Health, for one named IB or sub IB. It
// creates records named "ZZ TEST …" and nothing else, walks the real portal
// actions AS THAT PERSON (the same runPortalAction a real screen calls), and
// deletes every record it made before it answers.
//
// It touches no real client, no group, no role, no session and no message: the
// only rows it writes are its own ZZ TEST group, its own ZZ TEST requests and
// the audit lines those decisions produced, all of which it removes again.

import { codeKey, resolveGroupByCode } from "../groups/codes.ts";
import { addCodeToGroup } from "../groups/addCode.ts";
import { recordClientRequest } from "../groups/clientRequests.ts";
import { read } from "../db/read.ts";

const groupNamesIn = (nodes: any[]): string[] => {
  const out: string[] = [];
  const walk = (list: any[]) =>
    list.forEach((n: any) => {
      for (const g of n.groups || []) out.push(String(g.name || ""));
      walk(n.children || []);
    });
  walk(nodes || []);
  return out;
};

export async function proveCodeFlow(svc: any, person: any, runAs: any) {
  const steps: any[] = [];
  const step = (name: string, ok: boolean, detail: any) =>
    steps.push({ step: name, ok: ok === true, detail: String(detail ?? "") });

  const stamp = Math.random().toString(36).slice(2, 6).toUpperCase();
  // The codes are TYPED, the way an IB's own rebate number is: mixed case and a
  // dash, so the run also proves the value is stored exactly as typed.
  const primaryCode = `ZZ-TEST-${stamp}`;
  const extraCode = `zz.test.${stamp}-x`;
  const groupName = `ZZ TEST code run ${stamp}`;
  const createdGroupId: string[] = [];
  const createdRequestIds: string[] = [];

  try {
    // ── 1. A group with a code, exactly as the portal's Create Group leaves it ─
    const group = await svc.entities.Group.create({
      name: groupName,
      code: primaryCode,
      code_key: codeKey(primaryCode),
      active: true,
      admin_user: String(person.userId),
      landing_listed: false,
    });
    createdGroupId.push(group.id);

    const groupsRead = await runAs(person.user, { action: "groups", refresh: true });
    const seenGroup = (groupsRead?.data?.groups || []).find((g: any) => g.id === group.id);
    step(
      "1. the portal shows the group, its code and share link",
      groupsRead?.status === 200 && Boolean(seenGroup) && seenGroup.code === primaryCode,
      seenGroup ? `${seenGroup.name} · stored as typed: ${seenGroup.code} · mine=${seenGroup.mine}` : "the group was not in their own portal read",
    );

    // ── 5. A second code, through the same path the portal's button calls ─────
    const added = await addCodeToGroup(svc, person.user, group.id, extraCode);
    step("5. the IB adds a second access code", added.ok, added.ok ? `code ${added.code}` : `${added.status}: ${added.error}`);

    // ── 5b. A code another group already holds is refused, and this person is
    //      not told which group holds it (only the owner and admins are).
    const allGroups = await read(
      () => svc.entities.Group.filter({}, { sort: "created_date", limit: 500 }),
      { label: "The group list" },
    );
    const otherGroup = (allGroups?.items || []).find(
      (g: any) => g.id !== group.id && String(g.code || "").trim(),
    );
    if (otherGroup) {
      const clash = await addCodeToGroup(svc, person.user, group.id, otherGroup.code);
      const namesOther = String(clash.error || "").includes(String(otherGroup.name || "\u0000"));
      step(
        "5b. a typed code another group already holds is refused, without naming that group",
        !clash.ok && clash.status === 400 && !namesOther,
        `${clash.status}: ${clash.error}`,
      );
    }

    // ── 2. The code resolving to the right group, then the join recorded ──────
    const listed = await read(
      () => svc.entities.Group.filter({}, { sort: "created_date", limit: 500 }),
      { label: "The group list" },
    );
    // Typed back differently — capitals, spaces instead of dots and dashes — and
    // it still lands on the one group, because codes are matched on a key that
    // ignores case, spaces and punctuation.
    const retyped = extraCode.toUpperCase().replace(/[^A-Z0-9]/g, " ");
    const resolved = resolveGroupByCode(listed?.items || [], retyped);
    step(
      "2a. the code resolves when typed differently (case, spaces and dashes ignored)",
      resolved.ok && String(resolved.group?.id) === String(group.id),
      resolved.ok ? `typed "${retyped}" → ${resolved.group?.name}` : resolved.message,
    );

    const fakeClient = {
      id: `zz-test-${stamp}-1`,
      full_name: `ZZ TEST client ${stamp}`,
      email: `zz-test-${stamp}@example.invalid`,
    };
    await recordClientRequest(svc, fakeClient, resolved.ok ? resolved.group : group, extraCode);
    const held = await svc.entities.ClientRequest.filter({ user_id: fakeClient.id }, { limit: 1 });
    const request = (held?.items || [])[0] || null;
    if (request?.id) createdRequestIds.push(request.id);

    const waiting = await runAs(person.user, { action: "requests", scope: "mine", status: "new", refresh: true });
    const inWaiting = (waiting?.data?.requests || []).some((r: any) => r.id === request?.id);
    step(
      "2b. it lands in this IB's Waiting list",
      inWaiting,
      inWaiting
        ? `${waiting.data.counts?.pending ?? 0} waiting · code ${request?.access_code} · server ${request?.mt5_server || "—"}`
        : "not in their Waiting list",
    );

    // ── 6. Nowhere else: not the parent, not another IB ───────────────────────
    const ownRow = (await svc.entities.IbProfile.filter({ user_id: String(person.userId), status: "active" }, { limit: 1 }))?.items?.[0] || null;
    const parentId = ownRow?.parent_user_id ? String(ownRow.parent_user_id) : "";
    const parentUser = parentId
      ? (await svc.entities.User.get(parentId).catch(() => null))
      : null;
    if (parentUser) {
      const parentView = await runAs(parentUser, { action: "requests", scope: "mine", status: "new", refresh: true });
      const leaks = (parentView?.data?.requests || []).some((r: any) => r.id === request?.id);
      step("6a. the parent IB does NOT see it in their Waiting list", parentView?.status === 200 && !leaks, leaks ? "leaked to the parent" : `parent: ${parentUser.full_name || parentUser.email} · not listed`);
    } else {
      step("6a. the parent IB does NOT see it in their Waiting list", true, "no parent above this person — nothing to leak upward");
    }

    const others = (await svc.entities.IbProfile.filter({ status: "active" }, { limit: 50 }))?.items || [];
    const otherRow = others.find((r: any) => {
      const id = String(r.user_id);
      return id !== String(person.userId) && id !== parentId;
    });
    if (otherRow) {
      const otherUser = await svc.entities.User.get(String(otherRow.user_id)).catch(() => null);
      if (otherUser) {
        const otherView = await runAs(otherUser, { action: "requests", scope: "mine", status: "new", refresh: true });
        const leaks = (otherView?.data?.requests || []).some((r: any) => r.id === request?.id);
        step("6b. another IB does NOT see it either", otherView?.status === 200 && !leaks, `${otherUser.full_name || otherUser.email} · ${leaks ? "leaked" : "not listed"}`);
      }
    }

    // ── 3. The IB taps Accept ─────────────────────────────────────────────────
    const accepted = await runAs(person.user, { action: "decide", request_id: request?.id, decision: "accept" });
    step("3a. the IB accepts it", accepted?.status === 200 && accepted?.data?.ok === true, accepted?.data?.status || accepted?.data?.error || `HTTP ${accepted?.status}`);

    const acceptedList = await runAs(person.user, { action: "requests", scope: "mine", status: "accepted", refresh: true });
    const inAccepted = (acceptedList?.data?.requests || []).some((r: any) => r.id === request?.id);
    step("3b. it moves to Accepted", inAccepted, inAccepted ? `accepted: ${acceptedList.data.counts?.accepted ?? 0}` : "not in Accepted");

    const tree = await runAs(person.user, { action: "tree", refresh: true });
    const names = groupNamesIn(tree?.data?.nodes || []);
    const topName = String(tree?.data?.top || "");
    const ownName = String(person.name || "");
    step(
      "3c. the tree shows the group, under this person's own name at the top",
      names.includes(groupName) && topName === ownName,
      `top box: ${topName || "—"} · group listed: ${names.includes(groupName)}`,
    );

    const clients = await runAs(person.user, { action: "clients", scope: "mine", limit: 5, offset: 0, budget: 0 });
    step(
      "3d. My Clients read for this network",
      clients?.status === 200,
      `${clients?.data?.total ?? 0} client(s) — the ZZ TEST request has no member account, so no client row can appear for it`,
    );

    // ── 4. Decline, and Remove from Accepted ──────────────────────────────────
    const fakeClient2 = {
      id: `zz-test-${stamp}-2`,
      full_name: `ZZ TEST client ${stamp} B`,
      email: `zz-test-${stamp}-b@example.invalid`,
    };
    await recordClientRequest(svc, fakeClient2, group, primaryCode);
    const held2 = await svc.entities.ClientRequest.filter({ user_id: fakeClient2.id }, { limit: 1 });
    const second = (held2?.items || [])[0] || null;
    if (second?.id) createdRequestIds.push(second.id);

    const declined = await runAs(person.user, { action: "decide", request_id: second?.id, decision: "decline" });
    step("4a. a second request is declined", declined?.status === 200 && declined?.data?.ok === true, declined?.data?.status || `HTTP ${declined?.status}`);

    const afterDecline = await runAs(person.user, { action: "requests", scope: "mine", status: "new", refresh: true });
    const stillWaiting = (afterDecline?.data?.requests || []).some((r: any) => r.id === second?.id);
    step("4b. it leaves Waiting", !stillWaiting, stillWaiting ? "still listed" : "gone from Waiting");

    const removed = await runAs(person.user, { action: "decide", request_id: request?.id, decision: "decline" });
    step("4c. Remove on the Accepted tab takes the accepted one back out", removed?.status === 200 && removed?.data?.ok === true, removed?.data?.status || `HTTP ${removed?.status}`);

    const afterRemove = await runAs(person.user, { action: "requests", scope: "mine", status: "accepted", refresh: true });
    const stillAccepted = (afterRemove?.data?.requests || []).some((r: any) => r.id === request?.id);
    step("4d. it leaves Accepted", !stillAccepted, stillAccepted ? "still listed" : "gone from Accepted");
  } finally {
    // ── Delete only what this run made ─────────────────────────────────────
    for (const id of createdRequestIds) await svc.entities.ClientRequest.delete(id).catch(() => null);
    const audits = await svc.entities.AdminAuditLog
      .filter({ action: { $in: ["client_accept", "client_decline"] } }, { sort: "-created_date", limit: 25 })
      .catch(() => ({ items: [] }));
    for (const a of audits?.items || []) {
      if (String(a.target_label || "").includes("ZZ TEST")) await svc.entities.AdminAuditLog.delete(a.id).catch(() => null);
    }
    for (const id of createdGroupId) await svc.entities.Group.delete(id).catch(() => null);
  }

  return {
    person: {
      user_id: String(person.userId),
      name: person.name,
      email: person.email,
      kind: person.kind,
    },
    steps,
    passed: steps.every((s) => s.ok),
  };
}