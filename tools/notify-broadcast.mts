// One push per member, by group. Dry run unless --send. Never the owner. Skips members with no device.
//   disconnected : members with no working MT5 session (account in error, or approved but never linked)
//   subscribe    : members who are not paid and not exempt (on trial, or trial ended)
// Usage: thesystem-run tools/notify-broadcast.mts disconnected|subscribe [--send]
import pg from "pg";
import { sendWebPush } from "../app/shared/push/webpush.ts";
const OWNER = "6a74f2003f7b0b8c2e11b5c6";
const mode = process.argv[2]; const send = process.argv.includes("--send");
if (mode !== "disconnected" && mode !== "subscribe") { console.error("usage: notify-broadcast.mts disconnected|subscribe [--send]"); process.exit(2); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const q = async (s: string, p: any[] = []) => (await pool.query(s, p)).rows;
type Msg = { title: string; body: string };
let targets = new Map<string, Msg>();
if (mode === "disconnected") {
  const m: Msg = { title: "Your MT5 account needs reconnecting", body: "Your MT5 account isn't connected. Open the app and re-enter your MT5 login, password and server to get copying again." };
  const rows = await q(`
    select distinct owner from (
      select coalesce(a.data->>'owner_user_id', a.data->>'created_by_id') owner from e_fx_account a where a.data->>'status'='error'
      union
      select r.data->>'user_id' from e_m_t_access_request r where r.data->>'status'='approved' and coalesce(r.data->>'fx_session_id','')=''
    ) x where owner is not null and owner <> ''
      and owner not in (select coalesce(data->>'owner_user_id', data->>'created_by_id') from e_fx_account where coalesce(data->>'fx_session_id','')<>'' and data->>'status'='connected')`);
  for (const r of rows) targets.set(r.owner, m);
} else {
  const rows = await q(`
    select u.id, b.data bd from e_user u left join e_billing_account b on b.data->>'user_id' = u.id`);
  const now = Date.now(); const seen = new Set<string>();
  for (const r of rows) {
    const b = r.bd || {}; if (b.exempt === true || seen.has(r.id)) continue; seen.add(r.id);
    const paid = Date.parse(b.paid_until || ""); if (Number.isFinite(paid) && paid > now) continue;
    const grace = Date.parse(b.grace_until || ""); if (Number.isFinite(grace) && grace > now) continue;
    const trial = Date.parse(b.trial_ends_at || "");
    targets.set(r.id, Number.isFinite(trial) && trial > now
      ? { title: "Keep The System after your trial", body: "Subscribe now for $10/month to keep your charts, signals and copy trading running when your free trial ends." }
      : { title: "Your free trial has ended", body: "Subscribe for $10/month to get back into The System: charts, signals and copy trading." });
  }
}
targets.delete(OWNER);
let withDevice = 0, sent = 0, noDevice = 0;
for (const [id, msg] of targets) {
  const subs = (await q(`select data from e_push_subscription where data->>'owner_user_id'=$1 and data->>'active'='true' limit 20`, [id])).map((r) => r.data);
  if (!subs.length) { noDevice++; continue; }
  withDevice++;
  if (!send) continue;
  for (const s of subs) { const r = await sendWebPush({ endpoint: s.endpoint, p256dh: s.p256dh, auth: s.auth }, { ...msg, url: "/", tag: "sys-" + mode, at: Date.now() }, { ttl: 86400, urgency: "normal" }).catch(() => null); if (r?.ok) { sent++; } }
}
console.log(`${mode}: ${targets.size} members | ${withDevice} have a device | ${noDevice} have none` + (send ? ` | ${sent} device pushes sent` : ""));
if (!send) console.log("Dry run. Add --send to send.");
await pool.end();
