// Read-only: why can't this member sign in? Prints no passwords or hashes.
// Usage:  cd /opt/thesystem && sudo thesystem-run tools/login-check.mts someone@example.com
import pg from "pg";
const raw = process.argv[2] || ""; if (!raw) { console.error("usage: login-check.mts <email>"); process.exit(2); }
const email = raw.trim().toLowerCase();
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
console.log(`Looking for: "${email}"${raw !== raw.trim() ? " (had stray spaces)" : ""}`);
const users = await pool.query(`select id, created_date, data from e_user where lower(trim(data->>'email')) = $1`, [email]);
console.log(`Member records with this exact email: ${users.rows.length}`);
for (const u of users.rows) {
  const d = u.data;
  console.log(`  id ${u.id}  role ${d.role}  name ${d.full_name || d.username || "-"}  created ${String(u.created_date).slice(0, 10)}  last seen ${String(d.last_seen_at || d.last_login || d.last_active || "-").slice(0, 16)}`);
}
const cred = await pool.query(`select user_id, email, password_hash is not null as has_password, reset_token_hash is not null as reset_pending, reset_expires, updated_date from auth_credentials where lower(trim(email)) = $1`, [email]);
console.log(`Sign-in records: ${cred.rows.length}`);
for (const c of cred.rows) console.log(`  has password: ${c.has_password}  reset pending: ${c.reset_pending}${c.reset_expires ? " (expires " + String(c.reset_expires).slice(0, 16) + ")" : ""}  updated ${String(c.updated_date).slice(0, 16)}  points at member ${c.user_id}${users.rows.some((u) => u.id === c.user_id) ? " (matches)" : " (DOES NOT MATCH the member above)"}`);
const local = email.split("@")[0].replace(/[^a-z0-9]/g, "").slice(0, 8);
const near = await pool.query(`select data->>'email' as email, created_date from e_user where regexp_replace(lower(data->>'email'),'[^a-z0-9@]','','g') like $1 and lower(trim(data->>'email')) <> $2 limit 8`, [`${local}%`, email]);
console.log(`Similar emails (typos or another address): ${near.rows.length}`);
for (const n of near.rows) console.log(`  ${n.email}  created ${String(n.created_date).slice(0, 10)}`);
const g = process.env.GOOGLE_CLIENT_ID ? "on" : "off";
console.log(`\nGoogle sign-in on this server: ${g}. Old-system password fallback: ${process.env.OLD_LOGIN === "true" ? "on" : "off"}. Sign-up open: ${process.env.ALLOW_REGISTER === "true" || process.env.ALLOW_REGISTER === "1" ? "yes" : "no"}`);
let verdict = "";
if (!users.rows.length && !cred.rows.length) verdict = "No member with this email exists on the new server. They need to be added (or are using a different email).";
else if (users.rows.length && !cred.rows.length) verdict = "Member exists but has no sign-in record: they must use Forgot password (or the old-system fallback) to set one.";
else if (cred.rows.length && !cred.rows[0].has_password) verdict = "Member has no password set here yet: send them Forgot password.";
else if (users.rows.length > 1) verdict = "More than one member record has this email: needs merging.";
else if (cred.rows.length && !users.rows.some((u) => u.id === cred.rows[0].user_id)) verdict = "The sign-in record points at a different member id: needs repointing.";
else verdict = "Records look right. Likely a wrong password, or they signed up with Google. Use Forgot password.";
console.log(`\nVerdict: ${verdict}`);
await pool.end();
