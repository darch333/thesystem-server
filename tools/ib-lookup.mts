// Read-only: does this member exist, are they an IB, and which group (if any) holds this access code, who owns it.
// Usage: thesystem-run tools/ib-lookup.mts <member-email> <access-code>
import pg from "pg";
const [email, code] = process.argv.slice(2);
if (!email || !code) { console.error("usage: ib-lookup.mts <member-email> <access-code>"); process.exit(2); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const u = await pool.query(`SELECT id, data->>'role' role, data->>'group_id' group_id FROM e_user WHERE lower(data->>'email')=$1`, [email.trim().toLowerCase()]);
console.log(u.rows[0] ? `member: found, role=${u.rows[0].role || "member"}, in group=${u.rows[0].group_id || "none"}` : "member: NOT FOUND (she needs to create an account first)");
if (u.rows[0]) {
  const p = await pool.query(`SELECT data->>'status' status FROM e_ib_profile WHERE data->>'user_id'=$1`, [u.rows[0].id]);
  console.log(p.rows.length ? `IB profile: yes (${p.rows[0].status})` : "IB profile: none yet");
}
const key = code.trim().toLowerCase();
const g = await pool.query(`SELECT id, data->>'name' name, data->>'code' code, data->>'owner_user_id' owner, data->>'active' active FROM e_group WHERE lower(data->>'code')=$1 OR lower(data->>'code_key')=$1 OR data->'extra_codes'::text ILIKE '%'||$1||'%'`.replace("data->'extra_codes'::text", "(data->'extra_codes')::text"), [key]);
if (!g.rows.length) console.log(`group with code ${code}: NONE`);
for (const r of g.rows) console.log(`group with code ${code}: "${r.name}" owner=${r.owner ? (u.rows[0] && r.owner === u.rows[0].id ? "HER" : "someone else/set") : "NONE"} active=${r.active}`);
await pool.end();
