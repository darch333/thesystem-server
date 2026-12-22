// Creates the group "Straton One" with Angela as its admin, routes access code 27826607 to it
// (the group that holds the code is not edited), and moves everyone who used that code into Straton One.
// Safe to re-run. Usage: thesystem-run tools/straton-one.mts
import pg from "pg";
import crypto from "node:crypto";
import { signToken } from "../server/auth.ts";
const EMAIL = "angelajordan424@gmail.com", NAME = "Straton One", CODE = "27826607", OWN_CODE = "STRATONONE";
const OWNER = "6a74f2003f7b0b8c2e11b5c6";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const q = async (s: string, a: any[] = []) => (await pool.query(s, a)).rows;
const key = (v: any) => String(v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const she = (await q(`select id from e_user where lower(data->>'email')=$1`, [EMAIL]))[0];
if (!she) { console.error("Angela has no account"); process.exit(1); }
const token = signToken({ sub: OWNER }, process.env.JWT_SECRET!, 600);
const call = async (fn: string, body: any) => { const r = await fetch(`http://127.0.0.1:${process.env.PORT || "8080"}/api/apps/${process.env.APP_ID}/functions/${fn}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }); const t = await r.text(); let j: any = {}; try { j = JSON.parse(t); } catch {} return { status: r.status, j, t: t.slice(0, 300) }; };
if ((await q(`select 1 from e_ib_profile where data->>'user_id'=$1`, [she.id])).length) console.log("1. IB: already, skipped");
else { const r = await call("ibPortal", { action: "create_sub_ib", email: EMAIL }); console.log(`1. IB: HTTP ${r.status} ${r.j.ok ? "done" : r.j.error || r.t}`); if (!r.j.ok) process.exit(1); }
let g = (await q(`select id, data from e_group where data->>'name'=$1`, [NAME]))[0];
if (g) console.log("2. group: already exists, skipped");
else { const r = await call("groupCreate", { name: NAME, code: OWN_CODE, lead_user_id: she.id }); console.log(`2. group: HTTP ${r.status} ${r.j.ok ? "created" : r.j.error || r.t}`); if (!r.j.ok) process.exit(1); g = (await q(`select id, data from e_group where data->>'name'=$1`, [NAME]))[0]; }
console.log(`   admin_user = ${g.data.admin_user === she.id ? "Angela" : g.data.admin_user || "NOT SET"}`);
if (g.data.admin_user !== she.id) await pool.query(`update e_group set data = data || jsonb_build_object('admin_user',$2::text) where id=$1`, [g.id, she.id]), console.log("   set admin_user to Angela");
const route = (await q(`select id from e_code_route where data->>'key'=$1`, [key(CODE)]))[0];
if (route) { await pool.query(`update e_code_route set data = data || jsonb_build_object('group_id',$2::text,'ib_user_id',$3::text,'active',true) where id=$1`, [route.id, g.id, she.id]); console.log("3. route: updated"); }
else { await pool.query(`insert into e_code_route (id, data) values ($1,$2)`, [crypto.randomBytes(12).toString("hex"), { key: key(CODE), code: CODE, group_id: g.id, ib_user_id: she.id, active: true }]); console.log("3. route: created (new sign-ups on 27826607 now land in Straton One under Angela)"); }
const users = await q(`select id, data from e_user`);
const reqs = await q(`select data from e_m_t_access_request`);
const used = new Set<string>();
for (const u of users) if (key(u.data.signup_code) === key(CODE) || key(u.data.access_code) === key(CODE)) used.add(u.id);
for (const r of reqs) if (key(r.data.access_code || r.data.code) === key(CODE)) used.add(String(r.data.user_id));
const gname = new Map((await q(`select id, data->>'name' n from e_group`)).map((x) => [x.id, x.n]));
let moved = 0;
for (const u of users) {
  if (!used.has(u.id) || u.id === she.id) continue;
  const from = gname.get(u.data.group_id) || u.data.group_id || "no group";
  const set = `data = jsonb_set(data, '{group_id}', to_jsonb($1::text))`;
  if (u.data.group_id !== g.id) { await pool.query(`update e_user set ${set} where id=$2`, [g.id, u.id]); moved++; }
  await pool.query(`update e_m_t_access_request set ${set} where data->>'user_id'=$2`, [g.id, u.id]);
  await pool.query(`update e_client_request set data = jsonb_set(jsonb_set(data,'{group_id}',to_jsonb($1::text)),'{ib_user_id}',to_jsonb($3::text)) where data->>'user_id'=$2`, [g.id, u.id, she.id]);
  console.log(`   ${u.data.email} | from ${from} -> ${NAME}`);
}
console.log(`4. clients who used ${CODE}: ${used.size} found, ${moved} moved into ${NAME}`);
await pool.end();
