// Sends ONE push to each listed member asking them to re-enter their MT5 details. Dry run unless --send.
// Respects the member's own "connection alerts" switch. Usage: thesystem-run tools/notify-relink.mts a@x.com b@y.com [--send]
import pg from "pg";
import { sendWebPush } from "../app/shared/push/webpush.ts";
const send = process.argv.includes("--send");
const emails = process.argv.slice(2).filter((a) => !a.startsWith("--")).map((e) => e.trim().toLowerCase());
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const message = { title: "Your MT5 account needs reconnecting", body: "StarTrader isn't accepting the login saved for your MT5 account. Open the app and re-enter your MT5 login, password and server to get copying again.", url: "/", tag: "mt5-relink" };
for (const email of emails) {
  const u = (await pool.query(`select id from e_user where lower(trim(data->>'email'))=$1`, [email])).rows[0];
  if (!u) { console.log(email.padEnd(32), "no such member"); continue; }
  const set = (await pool.query(`select data from e_notification_setting where data->>'owner_user_id'=$1 limit 1`, [u.id])).rows[0]?.data;
  if (set && set.connection_alerts === false) { console.log(email.padEnd(32), "skipped: connection alerts switched off"); continue; }
  const subs = (await pool.query(`select data from e_push_subscription where data->>'owner_user_id'=$1 and data->>'active'='true' limit 20`, [u.id])).rows.map((r) => r.data);
  if (!subs.length) { console.log(email.padEnd(32), "skipped: no device"); continue; }
  if (!send) { console.log(email.padEnd(32), `would send to ${subs.length} device(s)`); continue; }
  let ok = 0;
  for (const s of subs) { const r = await sendWebPush({ endpoint: s.endpoint, p256dh: s.p256dh, auth: s.auth }, { ...message, at: Date.now() }, { ttl: 86400, urgency: "normal" }).catch(() => null); if (r?.ok) ok++; }
  console.log(email.padEnd(32), `sent to ${ok}/${subs.length} device(s)`);
}
if (!send) console.log("\nDry run. Add --send to send.");
await pool.end();
