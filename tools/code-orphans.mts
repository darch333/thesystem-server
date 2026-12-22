// Read-only by default: members who came in with a group's code but are NOT in that group.
// Usage: thesystem-run tools/code-orphans.mts [owner-email] [--apply] [--include-owned]
//  - with an owner email: only that owner's groups (all of their codes); without: every group.
//  - a member counts when their sign-up/access code, their MT5 access request code or their join request code
//    matches one of the group's codes (case, spaces and punctuation ignored) and their group_id is a different group.
//  - --apply moves members who have no group, or whose group has no owner, to the group their code names (user, access requests, join rows).
//  - members already in a group WITH an owner are listed but only moved with --include-owned.
import pg from "pg";
const args = process.argv.slice(2);
const apply = args.includes("--apply"), includeOwned = args.includes("--include-owned");
const ownerEmail = args.find((a) => !a.startsWith("--"));
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const q = async (s: string, a: any[] = []) => (await pool.query(s, a)).rows;
const key = (v: any) => String(v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

let groups = await q(`select id, data from e_group`);
if (ownerEmail) {
  const u = await q(`select id from e_user where lower(data->>'email')=lower($1)`, [ownerEmail]);
  if (u.length !== 1) { console.error(`found ${u.length} members for ${ownerEmail}`); process.exit(1); }
  const uid = u[0].id;
  groups = groups.filter((g) => String(g.data.admin_user || "") === uid || (Array.isArray(g.data.admins) && g.data.admins.includes(uid)) || String(g.data.owner_user_id || "") === uid);
  console.log(`${ownerEmail} owns ${groups.length} group(s): ${groups.map((g) => g.data.name).join(", ") || "none found"}`);
}
const allGroups = await q(`select id, data from e_group`);
const byId = new Map(allGroups.map((g) => [g.id, g]));
const codeOf = new Map<string, any>();
for (const g of groups) for (const c of [g.data.code, ...(Array.isArray(g.data.extra_codes) ? g.data.extra_codes : [])]) if (key(c)) codeOf.set(key(c), g);
console.log(`codes watched: ${[...codeOf.keys()].join(", ") || "none"}\n`);

const users = await q(`select id, data from e_user`);
const reqs = await q(`select data from e_m_t_access_request`);
const joins = await q(`select data from e_client_request`);
const codesByUser = new Map<string, Set<string>>();
const add = (uid: any, c: any) => { if (!uid || !key(c)) return; (codesByUser.get(String(uid)) || codesByUser.set(String(uid), new Set()).get(String(uid))!).add(key(c)); };
for (const u of users) { add(u.id, u.data.signup_code); add(u.id, u.data.access_code); }
for (const r of reqs) add(r.data.user_id, r.data.access_code || r.data.code);
for (const j of joins) add(j.data.user_id, j.data.code || j.data.access_code);

let n = 0, moved = 0;
for (const u of users) {
  const codes = codesByUser.get(u.id); if (!codes) continue;
  const hit = [...codes].map((c) => codeOf.get(c)).find(Boolean); if (!hit) continue;
  if (String(u.data.group_id || "") === hit.id) continue;
  n++;
  const held = u.data.group_id ? byId.get(String(u.data.group_id)) : null;
  const ownerless = !held || !held.data.admin_user;
  const why = !u.data.group_id ? "no group" : !held ? "group no longer exists" : ownerless ? `in "${held.data.name}" (no owner)` : `in "${held.data.name}" (has an owner)`;
  const doIt = apply && (ownerless || includeOwned);
  console.log(`${u.data.email || u.id} | joined ${String(u.created_date || u.data.created_date || "").slice(0, 10)} | ${why} -> ${hit.data.name}${apply ? (doIt ? "  MOVED" : "  left (owned group; add --include-owned)") : ""}`);
  if (doIt) {
    const set = `data = jsonb_set(data, '{group_id}', to_jsonb($1::text))`;
    await pool.query(`update e_user set ${set} where id=$2`, [hit.id, u.id]);
    await pool.query(`update e_m_t_access_request set ${set} where data->>'user_id'=$2`, [hit.id, u.id]);
    await pool.query(`update e_client_request set ${set} where data->>'user_id'=$2`, [hit.id, u.id]);
    moved++;
  }
}
console.log(`\n${n} member(s) came in with a watched code but are not in its group${apply ? `; ${moved} moved` : " (dry run, nothing changed; add --apply)"}`);
await pool.end();
