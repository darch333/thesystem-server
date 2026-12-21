// Read-only: who could be hitting "409 account already exists", and is any of it a real duplicate account?
// Usage:  cd /opt/thesystem && sudo thesystem-run tools/signup-409.mts
import pg from "pg";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const norm = (e: string) => { const [l, d] = String(e || "").trim().toLowerCase().split("@"); if (!d) return String(e || "").trim().toLowerCase();
  return /^(gmail|googlemail)\.com$/.test(d) ? `${l.split("+")[0].replace(/\./g, "")}@gmail.com` : `${l.split("+")[0]}@${d}`; };
const users = (await pool.query(`select id, created_date, data->>'email' as email, data->>'full_name' as name, data->>'role' as role from e_user`)).rows;
const creds = (await pool.query(`select user_id, email, password_hash is not null as has_pw, created_date from auth_credentials`)).rows;
console.log(`Members: ${users.length}   Sign-in records: ${creds.length}\n`);

const by = new Map<string, any[]>();
for (const u of users) { const k = norm(u.email); by.set(k, [...(by.get(k) || []), u]); }
const dups = [...by.entries()].filter(([, v]) => v.length > 1);
console.log(`1) Same person, more than one member record (exact or gmail dots/plus): ${dups.length}`);
for (const [k, v] of dups.slice(0, 40)) console.log(`   ${k}\n` + v.map((u) => `      id ${u.id}  ${u.email}  created ${String(u.created_date).slice(0, 10)}  ${u.name || "-"}${creds.some((c) => c.user_id === u.id) ? "  [has sign-in]" : "  [no sign-in]"}`).join("\n"));

const credFor = new Map(creds.map((c) => [c.user_id, c]));
const noCred = users.filter((u) => !credFor.has(u.id));
const noPw = creds.filter((c) => !c.has_pw);
console.log(`\n2) Members with NO sign-in record (typically moved over from Base44): ${noCred.length}`);
console.log(`3) Sign-in records with no password set yet: ${noPw.length}  <- these get a 409 if they press Create account`);
const credEmails = new Map(creds.map((c) => [String(c.email).toLowerCase(), c]));
const clash = users.filter((u) => credEmails.has(String(u.email || "").trim().toLowerCase()) && credEmails.get(String(u.email).trim().toLowerCase()).user_id !== u.id);
console.log(`4) Sign-in record exists for an email but belongs to a DIFFERENT member record: ${clash.length}`);
for (const u of clash.slice(0, 20)) console.log(`   ${u.email}  member ${u.id} vs sign-in points at ${credEmails.get(String(u.email).trim().toLowerCase()).user_id}`);

const recent = users.filter((u) => Date.now() - new Date(u.created_date).getTime() < 14 * 864e5).sort((a, b) => +new Date(b.created_date) - +new Date(a.created_date));
console.log(`\n5) Members created in the last 14 days: ${recent.length}`);
for (const u of recent.slice(0, 30)) console.log(`   ${String(u.created_date).slice(0, 16)}  ${u.email}  ${credFor.has(u.id) ? (credFor.get(u.id).has_pw ? "signed up with password" : "sign-in record, no password") : "NO sign-in record"}`);
console.log(`\nA 409 means the email already has a SIGN-IN record. Real duplicates are lines under 1) and 4); the rest are people who already had an account.`);
await pool.end();
