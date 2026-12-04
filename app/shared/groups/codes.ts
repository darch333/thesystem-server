// Group sign-up codes.
//
// A code is typed in by the person who runs the group — it is their own rebate
// number from the IB deal, which already exists, so it is NEVER generated here.
// Two things are kept apart on purpose:
//
//   * STORED, exactly as typed: only leading and trailing spaces are trimmed, so
//     the rebate number reads back the way it was handed out ("PCFX-10234").
//   * MATCHED, on a key that ignores case, spaces and punctuation, so a member
//     who types "pcfx 10234" still lands in the right group.
//
// Uniqueness is enforced on that same key, against every code every group
// answers to, because the entity schemas have no unique constraints (a `unique`
// flag is stored with the schema and ignored). The create and edit paths re-read
// after writing, so a code already taken is refused rather than leaving two
// groups answering to one code.

// The code as stored: exactly as typed, trimmed of leading/trailing spaces.
export function cleanCode(input: any): string {
  return String(input ?? "").trim().slice(0, 40);
}

// The match key: case, spaces and any other characters ignored.
export function codeKey(input: any): string {
  return String(input ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 32);
}

// A group's key, whether or not the row has been stamped with code_key yet.
export function keyOfGroup(group: any): string {
  return codeKey(group?.code_key || group?.code);
}

// EVERY code a group answers to: its own, plus any extra codes an admin added
// from Admin Control. Each is reduced to the same letters-and-digits key
// sign-up matches on, and a group is never listed twice for one code.
export function codesOfGroup(group: any): { code: string; key: string }[] {
  const raw = [group?.code, ...(Array.isArray(group?.extra_codes) ? group.extra_codes : [])];
  const out: { code: string; key: string }[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    const key = codeKey(value);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ code: cleanCode(value), key });
  }
  return out;
}

// Every key already in use, optionally ignoring one group (when editing it).
export function takenKeys(groups: any[], exceptId?: string | null): Set<string> {
  const out = new Set<string>();
  for (const g of groups || []) {
    if (!g?.id || g.id === exceptId) continue;
    for (const entry of codesOfGroup(g)) out.add(entry.key);
  }
  return out;
}

export function validateCodeShape(input: any): string | null {
  const key = codeKey(input);
  if (key.length < 3) return "A code needs at least 3 letters or numbers.";
  if (key.length > 32) return "Keep the code to 32 characters or fewer.";
  return null;
}

// The refusal when a typed code already belongs to another group. Only the owner
// and app admins are told which group holds it; an IB is told plainly that it is
// in use, so one person's group names never leak to another.
export function codeTakenMessage(holderName: any, showGroupName: boolean): string {
  const name = String(holderName || "").trim();
  return showGroupName && name
    ? `That access code is already in use by ${name}. Type a different one.`
    : "That access code is already in use. Type a different one.";
}

export type CodeMatch =
  | { ok: true; group: any }
  | { ok: false; reason: "missing" | "not_found" | "ambiguous" | "inactive"; message: string };

// The one place a code becomes a group. It never guesses: no match, more than
// one match and an inactive group are each refused with their own message.
export function resolveGroupByCode(groups: any[], input: any): CodeMatch {
  const key = codeKey(input);
  if (!key) {
    return { ok: false, reason: "missing", message: "Enter the access code your group admin gave you." };
  }
  // Any of a group's codes answers for it — its own and every extra one.
  const matches = (groups || []).filter(
    (g) => g?.id && codesOfGroup(g).some((entry) => entry.key === key)
  );
  if (matches.length === 0) {
    return {
      ok: false,
      reason: "not_found",
      message: "Access code not recognised. Please check the code with your group admin.",
    };
  }
  if (matches.length > 1) {
    // Two groups holding one code is never settled by picking one — that would
    // put the member in the wrong group. They are told to ask for a new code.
    return {
      ok: false,
      reason: "ambiguous",
      message: "That code is set on more than one group, so it cannot be used. Please ask your group admin for a new one.",
    };
  }
  const group = matches[0];
  if (group.active === false) {
    return {
      ok: false,
      reason: "inactive",
      message: "That access code is no longer active. Please check with your group admin.",
    };
  }
  return { ok: true, group };
}