// Read-only: everywhere a member is attached as an owner/IB (groups, code routes, IB profile) and who holds those codes.
// Usage: thesystem-run tools/owner-trace.mts <member-email>
import pg from "pg";
const email = process.argv[2];
if (!email) { console.error("usage: owner-trace.mts <email>"); process.exit(2); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const q = async (s: string, a: any[] = []) => (await pool.query(s, a)).rows;
const key = (v: any) => String(v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const u = await q(`select id, data from e_user where lower(data->>'email')=lower($1)`, [email]);
if (u.length !== 1) { console.error(`found ${u.length} members`); process.exit(1); }
const id = u[0].id, d = u[0].data;
console.log(`member ${email} id=${id} role=${d.role || "member"} group=${d.group_id || "none"} signup_code=${d.signup_code || ""}`);
const gs = await q(`select id, data from e_group where data::text like $1`, [`%${id}%`]);
console.log(`groups mentioning her id: ${gs.length}`);
for (const g of gs) console.log(`  "${g.data.name}" code=${g.data.code} extra=${JSON.stringify(g.data.extra_codes || [])} admin_user=${g.data.admin_user || ""} owner_user_id=${g.data.owner_user_id || ""} active=${g.data.active}`);
const rs = await q(`select data from e_code_route where data::text like $1`, [`%${id}%`]);
console.log(`code routes naming her: ${rs.length}`);
for (const r of rs) console.log(`  code=${r.data.code || r.data.key} group_id=${r.data.group_id} ib_user_id=${r.data.ib_user_id} active=${r.data.active}`);
const ps = await q(`select data from e_ib_profile where data->>'user_id'=$1`, [id]);
console.log(`IB profile: ${ps.length ? JSON.stringify(ps[0].data).slice(0, 400) : "none"}`);
const codes = new Set<string>();
for (const g of gs) for (const c of [g.data.code, ...(g.data.extra_codes || [])]) if (key(c)) codes.add(key(c));
for (const r of rs) if (key(r.data.code || r.data.key)) codes.add(key(r.data.code || r.data.key));
console.log(`her codes: ${[...codes].join(", ") || "none"}`);
const users = await q(`select id, data, created_date from e_user`);
const reqs = await q(`select data from e_m_t_access_request`);
const rc = new Map<string, Set<string>>();
const add = (uid: any, c: any) => { if (uid && key(c)) (rc.get(String(uid)) || rc.set(String(uid), new Set()).get(String(uid))!).add(key(c)); };
for (const x of users) { add(x.id, x.data.signup_code); add(x.id, x.data.access_code); }
for (const r of reqs) add(r.data.user_id, r.data.access_code || r.data.code);
const gname = new Map((await q(`select id, data->>'name' n from e_group`)).map((g) => [g.id, g.n]));
let n = 0;
for (const x of users) {
  const c = [...(rc.get(x.id) || [])].filter((k) => codes.has(k)); if (!c.length) continue;
  n++; console.log(`  ${x.data.email} | ${String(x.created_date || "").slice(0, 10)} | code ${c.join("/")} | group ${gname.get(x.data.group_id) || x.data.group_id || "none"}`);
}
console.log(`${n} member(s) came in with her codes`);
const joins = await q(`select data from e_client_request where data->>'ib_user_id'=$1`, [id]);
console.log(`join requests attributed to her: ${joins.length}`);
await pool.end();
