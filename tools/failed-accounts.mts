// Read-only: member accounts whose broker connection is in error, with the member's name and email so they can be contacted. Usage: thesystem-run tools/failed-accounts.mts
import pg from "pg";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const r = await pool.query(`select u.data->>'email' email, coalesce(u.data->>'full_name','') name, a.data->>'mt5_server' srv, '…'||right(coalesce(a.data->>'mt5_login',''),3) login, coalesce(substring(a.data->>'session_error' from 'stage=[a-z_]+'),'')||' '||coalesce(substring(a.data->>'session_error' from 'rejection=[a-z_]+'),'')||' '||left(coalesce(a.data->>'session_error',''),40) err, a.updated_date from e_fx_account a left join e_user u on u.id = a.data->>'owner_user_id' where a.data->>'status' = 'error' order by a.updated_date desc`);
console.log("accounts in error:", r.rows.length);
for (const x of r.rows) console.log(String(x.email).padEnd(34), String(x.name).slice(0, 22).padEnd(22), String(x.srv).padEnd(26), x.login, new Date(x.updated_date).toISOString().slice(0, 16), "|", x.err);
await pool.end();
