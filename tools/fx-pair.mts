// Read-only: shows the broker account rows of every member record that has this email, side by side (no passwords or tokens).
// Usage:  cd /opt/thesystem && sudo thesystem-run tools/fx-pair.mts someone@example.com
import pg from "pg";
const email = (process.argv[2] || "").trim().toLowerCase(); if (!email) { console.error("usage: fx-pair.mts <email>"); process.exit(2); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const users = (await pool.query(`select id, created_date from e_user where lower(trim(data->>'email'))=$1 order by created_date`, [email])).rows;
const cred = (await pool.query(`select user_id from auth_credentials where lower(trim(email))=$1`, [email])).rows[0]?.user_id;
for (const u of users) {
  console.log(`\n== member ${u.id}  created ${String(u.created_date).slice(0, 10)}${u.id === cred ? "  <- has the sign-in" : ""}`);
  const rows = (await pool.query(`select id, created_date, updated_date, data from e_fx_account where data::text like $1`, [`%${u.id}%`])).rows;
  if (!rows.length) console.log("   no broker account");
  for (const r of rows) {
    console.log(`   account row ${r.id}  created ${String(r.created_date).slice(0, 16)}  updated ${String(r.updated_date).slice(0, 16)}`);
    for (const [k, v] of Object.entries<any>(r.data || {})) { if (/pass|secret|token|key|session/i.test(k)) continue; const t = typeof v === "object" ? JSON.stringify(v) : String(v); if (t && t !== "null") console.log(`      ${k}: ${t.slice(0, 80)}`); }
  }
  const n = (await pool.query(`select count(*)::int n from e_auto_copy_order where data::text like $1`, [`%${u.id}%`])).rows[0].n;
  console.log(`   platform orders on this record: ${n}`);
}
await pool.end();
