// Read-only: MT5 access requests by status, and the pending ones with how long they have waited. Usage: thesystem-run tools/pending-access.mts
import pg from "pg";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const s = await pool.query(`select coalesce(data->>'status','?') st, count(*)::int n from e_m_t_access_request group by 1 order by 2 desc`);
console.log("== requests by status =="); for (const r of s.rows) console.log(String(r.n).padStart(5), r.st);
const p = await pool.query(`select data->>'email' email, data->>'mt5_server' srv, '…'||right(coalesce(data->>'mt5_login',''),3) login, coalesce(data->>'access_code','') code, left(coalesce(data->>'session_error',''),60) err, data->>'submitted_at' sub from e_m_t_access_request where data->>'status'='pending' order by data->>'submitted_at' limit 40`);
console.log("== pending, oldest first =="); for (const r of p.rows) console.log(String(r.email).padEnd(34), String(r.srv).padEnd(28), r.login, String(r.code).padEnd(10), r.sub, "|", r.err);
const a = await pool.query(`select case when coalesce(data->>'fx_session_id','')<>'' and coalesce(data->>'session_error','')='' then 'connected' when coalesce(data->>'session_error','')<>'' then 'failed: '||left(data->>'session_error',200) else 'approved, no session yet' end st, count(*)::int n from e_m_t_access_request where data->>'status'='approved' group by 1 order by 2 desc`);
const l = await pool.query(`select count(*)::int n, count(*) filter (where exists (select 1 from e_fx_account f where f.data->>'mt5_login' = r.data->>'mt5_login' and f.data->>'status'='connected'))::int linked from e_m_t_access_request r where r.data->>'status'='approved'`);
console.log("approved requests whose login has a connected account:", l.rows[0].linked, "of", l.rows[0].n);
console.log("== approved requests by connection =="); for (const r of a.rows) console.log(String(r.n).padStart(5), r.st);
await pool.end();
