// Read-only: asks the IB portal the same questions its screens ask (as the named admin) and prints COUNTS ONLY, no names or emails.
// Usage: thesystem-run tools/ib-diag.mts <admin-email>
import pg from "pg";
import { signToken } from "../server/auth.ts";
const email = process.argv[2]; if (!email) { console.error("usage: ib-diag.mts <admin-email>"); process.exit(2); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const u = await pool.query(`SELECT id FROM e_user WHERE lower(data->>'email')=$1`, [email.trim().toLowerCase()]);
if (!u.rows[0]) { console.error("no member with that email"); process.exit(1); }
const token = signToken({ sub: u.rows[0].id }, process.env.JWT_SECRET!, 600);
const call = async (body: any) => { const r = await fetch(`http://127.0.0.1:${process.env.PORT || "8080"}/api/apps/${process.env.APP_ID}/functions/ibPortal`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }); const t = await r.text(); try { return { status: r.status, j: JSON.parse(t) }; } catch { return { status: r.status, j: { raw: t.slice(0, 200) } }; } };
const all = await call({ action: "clients", scope: "all", limit: 24 });
console.log(`clients scope=all: HTTP ${all.status} total=${all.j.total} needs_code=${all.j.needs_code} error=${all.j.error ?? ""}`);
const mine = await call({ action: "clients", scope: "mine", limit: 24 });
console.log(`clients scope=mine: HTTP ${mine.status} total=${mine.j.total}`);
const g = await call({ action: "groups" });
console.log(`groups: HTTP ${g.status} count=${g.j.groups?.length} ownerless=${(g.j.groups || []).filter((x: any) => x.ownerless).length}`);
for (const x of (g.j.groups || [])) console.log(`   group "${x.name}" members=${x.members} owner=${x.owner_user_id ? "set" : "NONE"}`);
const d = await call({ action: "dashboard" });
console.log("dashboard keys:", Object.keys(d.j).join(","), "status", d.status);
const cnt = async (t: string) => (await pool.query(`select count(*)::int n from ${t}`)).rows[0].n;
console.log("rows: users", await cnt("e_user"), "groups", await cnt("e_group"), "ib_profile", await cnt("e_ib_profile"), "client_request", await cnt("e_client_request"), "mt_access", await cnt("e_m_t_access_request"));
const ug = await pool.query(`select count(*) filter (where coalesce(data->>'group_id','')<>'')::int with_group, count(*) filter (where coalesce(data->>'group_id','')='')::int without_group from e_user`);
console.log("users with group_id:", ug.rows[0].with_group, "without:", ug.rows[0].without_group);
await pool.end();
