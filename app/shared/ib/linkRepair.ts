// ── Repairing the parent line on IB rows that are already stored ────────────
//
// An IB row records who marked it twice: `marked_by` (written on every mark) and
// `parent_user_id` — the single line the portal actually reads when it decides
// whose network someone belongs to. When the two disagree, or the parent line is
// empty, the person is invisible to the IB who marked them and shows up only in
// the owner's tree.
//
// This settles the line from the stored records and from them alone:
//
//   * the marker is an active IB      -> the parent line must be that IB, repair
//   * the marker is the owner         -> left alone (the owner's tree holds every
//                                        IB on the platform anyway)
//   * the marker is an admin          -> left alone: an admin owns no IB line, so
//                                        nobody's portal can hold them. Listed.
//   * no marker anywhere              -> listed, never guessed
//   * the row and the audit log name
//     two different people            -> two candidates, listed, never guessed
//
// Nothing here writes. It returns a plan the caller can show, and apply.

import { isOwnerId } from "../access/owner.ts";

const str = (v: any) => (v === null || v === undefined ? "" : String(v));

// The actions that record a mark, and so name the person who did it.
const MARK_ACTIONS = new Set(["member_label", "ib_mark", "ib_sub_create", "admin_demote_ib", "main_admin_remove"]);

export interface LinkPlanEntry {
  user_id: string;
  name: string;
  email: string;
  stored_parent: string | null;
  stored_parent_name: string | null;
  marked_by: string | null;
  audit_marker: string | null;
  verdict: "current" | "repair" | "owner" | "admin" | "unknown" | "conflict";
  reason: string;
  row_id?: string;
  parent_user_id?: string;
  parent_kind?: string;
  proof?: string;
}

export interface LinkPlan {
  repairs: LinkPlanEntry[];
  current: LinkPlanEntry[];
  leave: LinkPlanEntry[];
  total: number;
}

const nameOf = (u: any) => u?.full_name || u?.email || "Member";

export function planIbLinks(args: {
  rows: any[];
  audits?: any[];
  usersById: Record<string, any>;
}): LinkPlan {
  const rows = args.rows || [];
  const usersById = args.usersById || {};
  const audits = args.audits || [];
  const activeIb = new Set(rows.map((r) => str(r.user_id)));

  // The newest audit entry naming each target, so one stored record can prove
  // who marked whom even when the row's own `marked_by` is missing.
  const auditedBy: Record<string, any> = {};
  for (const a of audits) {
    if (!MARK_ACTIONS.has(str(a?.action))) continue;
    const target = str(a?.target_id);
    if (!target || auditedBy[target]) continue;
    auditedBy[target] = a;
  }

  const repairs: LinkPlanEntry[] = [];
  const current: LinkPlanEntry[] = [];
  const leave: LinkPlanEntry[] = [];

  for (const row of rows) {
    const userId = str(row.user_id);
    const user = usersById[userId] || null;
    const audit = auditedBy[userId] || null;
    const rowMarker = row?.marked_by ? str(row.marked_by) : null;
    const auditMarker = audit ? str(audit.actor_user_id) || null : null;
    const storedParent = row?.parent_user_id ? str(row.parent_user_id) : null;

    const base: LinkPlanEntry = {
      user_id: userId,
      name: nameOf(user),
      email: user?.email || "",
      stored_parent: storedParent,
      stored_parent_name: storedParent ? nameOf(usersById[storedParent]) : null,
      marked_by: rowMarker,
      audit_marker: auditMarker,
      verdict: "unknown",
      reason: "",
    };

    // Two records naming two different people is never a repair.
    if (rowMarker && auditMarker && rowMarker !== auditMarker) {
      leave.push({
        ...base,
        verdict: "conflict",
        reason: `two candidates: the IB row says ${nameOf(usersById[rowMarker])}, the audit log says ${nameOf(usersById[auditMarker])}`,
      });
      continue;
    }

    const marker = rowMarker || auditMarker;
    const proof = rowMarker
      ? `IB record marked_by = ${nameOf(usersById[rowMarker])}${audit ? `, audit ${audit.action} at ${str(audit.at).slice(0, 16)}` : ""}`
      : audit
        ? `audit ${audit.action} at ${str(audit.at).slice(0, 16)} names ${nameOf(usersById[auditMarker])}`
        : "";

    if (!marker) {
      leave.push({ ...base, verdict: "unknown", reason: "no record names who marked them" });
      continue;
    }

    if (isOwnerId(marker)) {
      leave.push({
        ...base,
        verdict: "owner",
        reason: `marked by the owner — the owner's tree already holds them, nothing to reparent`,
        proof,
      });
      continue;
    }

    if (activeIb.has(marker)) {
      if (storedParent === marker) {
        current.push({ ...base, verdict: "current", reason: "already under the IB who marked them", proof });
      } else {
        repairs.push({
          ...base,
          verdict: "repair",
          row_id: str(row.id),
          parent_user_id: marker,
          parent_kind: isOwnerId(marker) ? "owner" : "ib",
          reason: `parent line is ${storedParent ? nameOf(usersById[storedParent]) : "empty"} but they were marked by ${nameOf(usersById[marker])}`,
          proof,
        });
      }
      continue;
    }

    if (usersById[marker]?.role === "admin") {
      leave.push({
        ...base,
        verdict: "admin",
        reason: `marked by an admin (${nameOf(usersById[marker])}), who holds no IB line — nothing to attach them to`,
        proof,
      });
      continue;
    }

    leave.push({
      ...base,
      verdict: "unknown",
      reason: `the marker ${nameOf(usersById[marker])} is not an IB and not an admin`,
      proof,
    });
  }

  return { repairs, current, leave, total: rows.length };
}