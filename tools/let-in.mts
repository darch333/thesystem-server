// Lets a member straight into the app with NO MT5 form: marks their join accepted (the same way an IB's Accept does) and sets access active.
// Dry run by default. Usage: thesystem-run tools/let-in.mts email@example.com [--apply]
import pg from "pg";
const email = (process.argv[2] || "").trim().toLowerCase(); const apply = process.argv.includes("--apply");
if (!email || email.startsWith("--")) { console.error("usage: let-in.mts <email> [--apply]"); process.exit(2); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const u = (await pool.query(`select id, data from e_user where lower(trim(data->>'email'))=$1`, [email])).rows[0];
if (!u) { console.log("No member with that email."); process.exit(0); }
const d = u.data || {};
console.log("member:", u.id, "| group:", d.group_id || "none", "| access_status:", d.access_status || "-", "| details_needed:", d.details_needed ?? "-");
const cr = (await pool.query(`select id, data->>'status' st, data->>'group_id' gid from e_client_request where data->>'user_id'=$1`, [u.id])).rows;
const mt = (await pool.query(`select id, data->>'status' st from e_m_t_access_request where data->>'user_id'=$1`, [u.id])).rows;
console.log("join rows:", JSON.stringify(cr), "| mt5 requests:", JSON.stringify(mt));
if (mt.some((r) => r.st === "revoked") || d.access_status === "revoked") console.log("NOTE: she was revoked before; this will NOT undo that automatically, say so if you want it.");
if (!apply) { console.log("\nDry run. Add --apply to let her in."); await pool.end(); process.exit(0); }
const now = new Date().toISOString();
if (cr.length) await pool.query(`update e_client_request set data = data || jsonb_build_object('status','accepted','decided_at',$2::text) where data->>'user_id'=$1`, [u.id, now]);
else await pool.query(`insert into e_client_request (id, data) values (gen_random_uuid()::text, $1::jsonb)`, [JSON.stringify({ user_id: u.id, group_id: d.group_id || "", group_name: null, ib_user_id: "", name: d.full_name || email, email, status: "accepted", decided_at: now, at: now })]);
await pool.query(`update e_user set data = data || '{"access_status":"active","details_needed":false,"details_waived":true}'::jsonb where id=$1`, [u.id]);
console.log("Done. She is let in with no MT5 form. If she still sees a form, tell me what it says.");
await pool.end();
