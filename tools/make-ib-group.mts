// Makes a member an IB (under the owner), creates the group that holds her access code with her as its lead,
// and sets that group's own 10x challenge link. Uses the app's own functions as the owner, so every rule still applies.
// Safe to re-run: each step is skipped if it is already done.
// Usage: thesystem-run tools/make-ib-group.mts <member-email> <access-code> "<group name>" <challenge-link>
import pg from "pg";
import { signToken } from "../server/auth.ts";
const [email, code, name, link] = process.argv.slice(2);
if (!email || !code || !name || !link) { console.error('usage: make-ib-group.mts <member-email> <access-code> "<group name>" <challenge-link>'); process.exit(2); }
let challenge = ""; try { const u = new URL(link); if (!/^https?:$/.test(u.protocol)) throw 0; challenge = u.toString(); } catch { console.error("That is not a full link."); process.exit(2); }
const OWNER = "6a74f2003f7b0b8c2e11b5c6";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const she = (await pool.query(`SELECT id FROM e_user WHERE lower(data->>'email')=$1`, [email.trim().toLowerCase()])).rows[0];
if (!she) { console.error("No member with that email. She needs to create an account first."); process.exit(1); }
const token = signToken({ sub: OWNER }, process.env.JWT_SECRET!, 600);
const call = async (fn: string, body: any) => { const r = await fetch(`http://127.0.0.1:${process.env.PORT || "8080"}/api/apps/${process.env.APP_ID}/functions/${fn}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }); const t = await r.text(); let j: any = {}; try { j = JSON.parse(t); } catch {} return { status: r.status, j, t: t.slice(0, 300) }; };
const has = (await pool.query(`SELECT 1 FROM e_ib_profile WHERE data->>'user_id'=$1`, [she.id])).rows.length > 0;
if (has) console.log("1. IB: already an IB, skipped");
else { const r = await call("ibPortal", { action: "create_sub_ib", email }); console.log(`1. IB: HTTP ${r.status} ${r.j.ok ? "done" : r.j.error || r.t}`); if (!r.j.ok) { await pool.end(); process.exit(1); } }
const key = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
const g0 = (await pool.query(`SELECT id FROM e_group WHERE upper(regexp_replace(coalesce(data->>'code_key',data->>'code'),'[^A-Za-z0-9]','','g'))=$1`, [key])).rows[0];
if (g0) console.log("2. group: already exists, skipped");
else { const r = await call("groupCreate", { name, code, lead_user_id: she.id }); console.log(`2. group: HTTP ${r.status} ${r.j.ok ? "created" : r.j.error || r.t}`); if (!r.j.ok) { await pool.end(); process.exit(1); } }
const g = (await pool.query(`SELECT id, data->>'name' name FROM e_group WHERE upper(regexp_replace(coalesce(data->>'code_key',data->>'code'),'[^A-Za-z0-9]','','g'))=$1`, [key])).rows;
if (g.length !== 1) { console.error(`expected one group for that code, found ${g.length}`); await pool.end(); process.exit(1); }
await pool.query(`UPDATE e_group SET data = data || jsonb_build_object('challenge_url',$2::text) WHERE id=$1`, [g[0].id, challenge]);
console.log(`3. link: ${g[0].name}: challenge_url set`);
await pool.end();
