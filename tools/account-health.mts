// Read-only: how many member broker accounts are connected, and which are failing and why (logins masked to the last 3 digits). Usage: thesystem-run tools/account-health.mts
import pg from "pg";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const s = await pool.query(`select coalesce(data->>'status','?') st, coalesce(left(data->>'session_error',90),'') err, count(*)::int n from e_fx_account group by 1,2 order by 3 desc limit 25`);
console.log("== accounts by status / last error ==");
for (const r of s.rows) console.log(String(r.n).padStart(4), r.st.padEnd(14), r.err);
const f = await pool.query(`select data->>'mt5_server' srv, '…'||right(coalesce(data->>'mt5_login',''),3) login, data->>'status' st, left(coalesce(data->>'session_error',''),70) err, data->>'probe_fails' pf, data->>'session_verified_at' ver, updated_date from e_fx_account where coalesce(data->>'status','') <> 'connected' or coalesce(data->>'session_error','') <> '' order by updated_date desc limit 25`);
console.log("== failing accounts, newest first ==");
for (const r of f.rows) console.log(String(r.srv).padEnd(28), r.login, String(r.st).padEnd(12), "fails", r.pf, "verified", r.ver, "|", r.err);
await pool.end();
