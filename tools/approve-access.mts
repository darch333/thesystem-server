// Approves a member's pending MT5 access request exactly as the owner pressing Approve on the board would (also opens their session).
// Usage: thesystem-run tools/approve-access.mts email@example.com
import pg from "pg";
import { signToken } from "../server/auth.ts";
const email = (process.argv[2] || "").trim().toLowerCase(); if (!email) { console.error("usage: approve-access.mts <email>"); process.exit(2); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const r = await pool.query(`select id, data->>'status' st, data->>'mt5_server' srv, '…'||right(coalesce(data->>'mt5_login',''),3) login, left(coalesce(data->>'session_error',''),120) err, created_date from e_m_t_access_request where lower(data->>'email') = $1 order by created_date desc`, [email]);
await pool.end();
if (!r.rows.length) { console.log("No MT5 access request found for", email, "- they have not submitted MT5 details yet."); process.exit(0); }
for (const x of r.rows) console.log("request", x.id, x.st, x.srv, x.login, x.err ? "| " + x.err : "");
const row = r.rows.find((x) => x.st === "pending") || r.rows[0];
const token = signToken({ sub: "6a74f2003f7b0b8c2e11b5c6" }, process.env.JWT_SECRET!, 300);
const res = await fetch(`http://127.0.0.1:${process.env.PORT || "8080"}/api/apps/${process.env.APP_ID}/functions/approveMtAccessRequest`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ id: row.id }) });
console.log(`approved request ${row.id}: HTTP ${res.status}`, (await res.text()).slice(0, 800));
