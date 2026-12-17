// Makes a one-hour password-reset link for an existing member, to send them yourself when the email does not arrive.
// Prints a private link: send it only to that member. Usage:  cd /opt/thesystem && sudo thesystem-run tools/reset-link.mts someone@example.com
import pg from "pg";
import { randomBytes, createHash } from "node:crypto";
const email = (process.argv[2] || "").trim().toLowerCase(); if (!email) { console.error("usage: reset-link.mts <email>"); process.exit(2); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const u = await pool.query(`select id from e_user where lower(trim(data->>'email'))=$1 limit 1`, [email]);
if (!u.rows[0]) { console.log("No member with that email."); process.exit(1); }
await pool.query(`insert into auth_credentials(user_id,email) values ($1,$2) on conflict do nothing`, [u.rows[0].id, email]);
const tok = randomBytes(24).toString("hex");
const r = await pool.query(`update auth_credentials set reset_token_hash=$2, reset_expires=now()+interval '1 hour' where lower(email)=$1 returning 1`, [email, createHash("sha256").update(tok).digest("hex")]);
if (!r.rows[0]) { console.log("Could not create the sign-in record."); process.exit(1); }
const base = (process.env.APP_URL || process.env.PUBLIC_URL || "https://thesystemplatform.com").replace(/\/$/, "");
console.log(`Link (works once, for 1 hour):\n${base}/reset-password?token=${tok}`);
await pool.end();
