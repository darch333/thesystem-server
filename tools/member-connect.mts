// Read-only: why can this member not connect MT5? Shows their account(s), access requests and errors. No passwords/keys printed.
// Usage: thesystem-run tools/member-connect.mts email@example.com
import pg from "pg";
const email = (process.argv[2] || "").toLowerCase(); if (!email) { console.error("usage: member-connect.mts <email>"); process.exit(2); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const safe = (d: any) => { const o: Record<string, any> = {}; for (const [k, v] of Object.entries(d || {})) if (!/pass|secret|token|key|cipher|enc/i.test(k) && typeof v !== "object") o[k] = v; return o; };
const u = await pool.query(`select id, data, created_date from e_user where lower(data->>'email') = $1`, [email]);
console.log("USER rows:", u.rows.length);
for (const x of u.rows) console.log(JSON.stringify({ id: x.id, ...safe(x.data) }).slice(0, 500));
const id = u.rows[0]?.id;
for (const t of ["e_m_t_access_request", "e_client_request"]) {
  const r = await pool.query(`select id, data, created_date, updated_date from ${t} where lower(data::text) like $1 order by created_date`, [`%${email}%`]);
  console.log(`\n${t}:`, r.rows.length);
  for (const x of r.rows) console.log("id", x.id, new Date(x.created_date).toISOString().slice(0, 16), JSON.stringify(safe(x.data)).slice(0, 300));
}
if (id) {
  const a = await pool.query(`select data, created_date, updated_date from e_fx_account where data->>'owner_user_id' = $1 order by created_date`, [id]);
  console.log("\nFX ACCOUNTS:", a.rows.length);
  for (const x of a.rows) console.log(new Date(x.updated_date).toISOString().slice(0, 16), JSON.stringify(safe(x.data)).slice(0, 900));
}
await pool.end();
