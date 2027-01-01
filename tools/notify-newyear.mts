// Happy New Year push to every member with a device, the owner included. Dry run unless --send.
// Usage: thesystem-run tools/notify-newyear.mts [--owner-only] [--send]
import pg from "pg";
import { sendWebPush } from "../app/shared/push/webpush.ts";
const send = process.argv.includes("--send");
const ownerOnly = process.argv.includes("--owner-only"); // just the owner, e.g. to catch up after the main send
const OWNER = "6a74f2003f7b0b8c2e11b5c6";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const q = async (s: string, p: any[] = []) => (await pool.query(s, p)).rows;
const msg = { title: "Happy New Year from The System", body: "Wishing you a great 2027. The new look is live, so open the app and have a look around." };
const members = (await q(`select id from e_user`)).map((r) => r.id as string).filter((id) => id && (!ownerOnly || id === OWNER));
let withDevice = 0, noDevice = 0, sent = 0;
for (const id of members) {
  const subs = (await q(`select data from e_push_subscription where data->>'owner_user_id'=$1 and data->>'active'='true' limit 20`, [id])).map((r) => r.data);
  if (!subs.length) { noDevice++; continue; }
  withDevice++;
  if (!send) continue;
  for (const s of subs) {
    const r = await sendWebPush({ endpoint: s.endpoint, p256dh: s.p256dh, auth: s.auth }, { ...msg, url: "/", tag: "sys-newyear-2027", at: Date.now() }, { ttl: 86400, urgency: "normal" }).catch(() => null);
    if (r?.ok) sent++;
  }
}
console.log(`newyear: ${members.length} members | ${withDevice} have a device | ${noDevice} have none` + (send ? ` | ${sent} device pushes sent` : ""));
if (!send) console.log("Dry run. Add --send to send.");
await pool.end();
