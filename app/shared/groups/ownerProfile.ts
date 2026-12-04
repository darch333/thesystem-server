// A group owner's public profile: the only group data the landing page may see.
//
// The landing page calls groupOwnerProfiles, which runs with service role and
// returns exactly the fields shaped below — never a group id, member list,
// email, login, telegram chat id or any other setting.

export const PUBLIC_PROFILE_TEXT = [
  ["owner_name", 80],
  ["owner_photo_url", 600],
  ["owner_role_label", 40],
  ["owner_bio", 700],
  ["owner_country", 60],
  ["owner_base", 80],
  ["owner_style", 80],
  ["owner_markets", 120],
  ["owner_instagram", 160],
  ["owner_telegram", 200]
];

export const PROFILE_NUMBERS = [
  ["owner_age", 0, 120],
  ["owner_years", 0, 60]
];

const text = (value, max) => String(value ?? "").trim().slice(0, max);
const num = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

// The landing page matches a partner group by its group name, so this is the
// only identifier that leaves the server (e.g. "DTG" -> "dtg").
export function profileKey(name) {
  return String(name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function shapePublicProfile(group) {
  const profile = { key: profileKey(group?.name) };
  for (const [field, max] of PUBLIC_PROFILE_TEXT) {
    profile[field] = text(group?.[field], max);
  }
  for (const [field] of PROFILE_NUMBERS) {
    profile[field] = num(group?.[field]);
  }
  return profile;
}

export const hasOwnerProfile = (group) => Boolean(text(group?.owner_name, 80));

// Only the profile fields that were sent are written, so a partial save can
// never blank out a field the editor did not touch.
export function sanitizeProfile(input) {
  const out = {};
  for (const [field, max] of PUBLIC_PROFILE_TEXT) {
    if (!(field in input)) continue;
    const value = text(input[field], max);
    if (field === "owner_photo_url" && value && !/^https:\/\//i.test(value)) continue;
    out[field] = value;
  }
  for (const [field, min, max] of PROFILE_NUMBERS) {
    if (!(field in input)) continue;
    const value = num(input[field]);
    out[field] = value === null ? null : Math.min(Math.max(value, min), max);
  }
  return out;
}