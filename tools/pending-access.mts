// Read-only: MT5 access requests by status, and the pending ones with how long they have waited. Usage: thesystem-run tools/pending-access.mts
import pg from "pg";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const s = await pool.query(`select coalesce(data->>'status','?') st, count(*)::int n from e_m_t_access_request group by 1 order by 2 desc`);
console.log("== requests by status =="); for (const r of s.rows) console.log(String(r.n).padStart(5), r.st);
const p = await pool.query(`select data->>'email' email, data->>'mt5_server' srv, '…'||right(coalesce(data->>'mt5_login',''),3) login, coalesce(data->>'access_code','') code, left(coalesce(data->>'session_error',''),60) err, data->>'submitted_at' sub from e_m_t_access_request where data->>'status'='pending' order by data->>'submitted_at' limit 40`);
console.log("== pending, oldest first =="); for (const r of p.rows) console.log(String(r.email).padEnd(34), String(r.srv).padEnd(28), r.login, String(r.code).padEnd(10), r.sub, "|", r.err);
await pool.end();
