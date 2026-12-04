// ── One more access code for a group ────────────────────────────────────────
//
// A group already has the code it was created with. This adds another that
// signs a member into the same group, so the group can be handed several codes
// without any of them being taken away. Each code is TYPED IN and stored exactly
// as typed, and is refused when another group already answers to it (compared
// ignoring case, spaces and punctuation), so a code can only ever settle exactly
// one group. Nothing here ever generates a code.
//
// Who may add one: the owner of the app, the group's own owner, and the IB above
// that owner. So a sub IB hands out codes for their own group without waiting on
// anybody, and a parent IB can hand their own sub IB another code.
//
// It lives here rather than inside the function so the portal and the proof run
// exercise the same permission and the same write.

import { cleanCode, codeKey, codeTakenMessage, codesOfGroup, validateCodeShape } from "./codes.ts";
import { isOwnerId } from "../access/owner.ts";
import { ibRows, networkIdsFrom } from "../access/ibnetwork.ts";
import { read } from "../db/read.ts";

export interface AddCodeResult {
  ok: boolean;
  status: number;
  error?: string;
  code?: string;
  group?: { id: string; name: string; code: string; extra_codes: string[] };
  extras?: string[];
}

export async function addCodeToGroup(
  svc: any,
  user: any,
  groupId: string,
  rawCode: any,
): Promise<AddCodeResult> {
  if (!user?.id) return { ok: false, status: 401, error: "Unauthorised" };
  if (!groupId) return { ok: false, status: 400, error: "group_id is required" };

  const group = await read(() => svc.entities.Group.get(String(groupId)), {
    tries: 3,
    label: "Reading that group",
  }).catch((e: any) => (e?.status === 404 ? null : Promise.reject(e)));
  if (!group) return { ok: false, status: 404, error: "Group not found" };

  let allowed = isOwnerId(user.id) || String(group.admin_user || "") === String(user.id);
  if (!allowed && group.admin_user) {
    const ibList = await ibRows(svc);
    allowed = networkIdsFrom(ibList, String(user.id)).includes(String(group.admin_user));
  }
  if (!allowed) {
    return { ok: false, status: 403, error: "Only this group’s owner can add a code to it." };
  }

  const code = cleanCode(rawCode);
  const shape = validateCodeShape(code);
  if (shape) return { ok: false, status: 400, error: shape };
  const key = codeKey(code);

  const page = await read(
    () => svc.entities.Group.filter({}, { sort: "created_date", limit: 500 }),
    { tries: 3, label: "Reading the group codes" },
  );
  const groups = page?.items || [];
  const holder = groups.find((g: any) => g.id !== group.id && codesOfGroup(g).some((e: any) => e.key === key));
  if (holder) {
    // Only the owner and app admins are told which group holds the code.
    const showName = isOwnerId(user.id) || user.role === "admin";
    return { ok: false, status: 400, error: codeTakenMessage(holder.name, showName) };
  }
  if (codesOfGroup(group).some((e: any) => e.key === key)) {
    return { ok: false, status: 400, error: `${group.name} already answers to ${code}.` };
  }

  // The primary code stays where it is; only the extra list grows.
  const primaryKey = codeKey(group.code_key || group.code);
  const extras = (Array.isArray(group.extra_codes) ? group.extra_codes : [])
    .map((c: any) => cleanCode(c))
    .filter((c: string) => codeKey(c) && codeKey(c) !== primaryKey);

  const next = [...extras, code];
  const updated = await svc.entities.Group.update(group.id, { extra_codes: next });
  const saved = Array.isArray(updated?.extra_codes) ? updated.extra_codes : next;

  return {
    ok: true,
    status: 200,
    code,
    extras: saved,
    group: {
      id: group.id,
      name: group.name,
      code: group.code || "",
      extra_codes: saved,
    },
  };
}