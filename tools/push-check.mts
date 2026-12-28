// Read-only: why are some members not getting push notifications? Usage: thesystem-run tools/push-check.mts [member-email]
import pg from "pg";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const q = async (sql: string, p: any[] = []) => (await pool.query(sql, p)).rows;
const email = (process.argv[2] || "").trim().toLowerCase();
console.log("VAPID keys set in env:", !!process.env.VAPID_PUBLIC_KEY, !!process.env.VAPID_PRIVATE_KEY, "(if both false, the built-in old keys are used)");
const subs = await q(`select coalesce(data->>'active','?') a, coalesce(data->>'invalid_reason','') why, count(*)::int n from e_push_subscription group by 1,2 order by 3 desc`);
console.log("\n== subscriptions =="); for (const r of subs) console.log(String(r.n).padStart(5), "active=" + r.a, r.why);
const act = (await q(`select count(*)::int n, count(distinct data->>'owner_user_id')::int people from e_push_subscription where data->>'active'='true'`))[0];
console.log("active devices:", act.n, "| people with one:", act.people, act.n > 1000 ? "  <-- OVER 1000: the sender only reads the first 1000 devices!" : "");
const dev = await q(`select coalesce(data->>'device_label','?') d, count(*)::int n from e_push_subscription where data->>'active'='true' group by 1 order by 2 desc limit 8`);
console.log("\n== active devices by type =="); for (const r of dev) console.log(String(r.n).padStart(5), r.d);
const eps = await q(`select split_part(split_part(data->>'endpoint','//',2),'/',1) host, count(*)::int n from e_push_subscription where data->>'active'='true' group by 1 order by 2 desc`);
console.log("\n== active by push service =="); for (const r of eps) console.log(String(r.n).padStart(5), r.host);
const led = await q(`select data->>'reason' reason, count(*)::int n from e_repair_log where data->>'timeframe'='PUSH' and created_date > now() - interval '7 days' and data->>'reason' in ('sent','failed','retired','stale_skipped','queued','digested') group by 1 order by 2 desc`);
console.log("\n== last 7 days =="); for (const r of led) console.log(String(r.n).padStart(6), r.reason);
const errs = await q(`select coalesce(data->'old_value'->>'error','') e, coalesce(data->'old_value'->>'device','') d, count(*)::int n from e_repair_log where data->>'timeframe'='PUSH' and created_date > now() - interval '7 days' and data->>'reason' in ('failed','retired') group by 1,2 order by 3 desc limit 12`);
console.log("\n== why sends failed (error | device) =="); for (const r of errs) console.log(String(r.n).padStart(5), r.e, "|", r.d);
const off = await q(`select count(*)::int n from e_notification_setting where data->>'signals_desk'='false'`);
console.log("\nmembers with Signals desk alerts switched off:", off[0].n);
const evs = await q(`select date_trunc('day', created_date)::date d, count(*) filter (where data->>'reason'='event')::int events, count(*) filter (where data->>'reason'='stale_skipped')::int stale, count(*) filter (where data->>'reason'='sent')::int sent from e_repair_log where data->>'timeframe'='PUSH' and created_date > now() - interval '5 days' group by 1 order by 1`);
console.log("\n== per day: events | skipped as stale | sent =="); for (const r of evs) console.log(String(r.d).slice(0, 10), r.events, r.stale, r.sent);
const bykind = await q(`select date_trunc('day', created_date)::date d, coalesce(data->'old_value'->>'kind','?') k, count(*)::int n from e_repair_log where data->>'timeframe'='PUSH' and data->>'reason'='sent' and created_date > now() - interval '5 days' group by 1,2 order by 1,2`);
console.log("\n== sent per day by kind =="); for (const r of bykind) console.log(String(r.d).slice(0, 10), r.k, r.n);
const evk = await q(`select date_trunc('day', created_date)::date d, coalesce(data->'old_value'->>'kind','?') k, count(*)::int n, coalesce(max((data->'old_value'->>'recipients')::int),0) maxrec from e_repair_log where data->>'timeframe'='PUSH' and data->>'reason'='event' and created_date > now() - interval '5 days' group by 1,2 order by 1,2`);
console.log("\n== events per day by kind (most recipients on one) =="); for (const r of evk) console.log(String(r.d).slice(0, 10), r.k, r.n, r.maxrec);
const made = await q(`select created_date::date d, count(*)::int n from e_push_subscription where data->>'active'='true' group by 1 order by 1 desc limit 8`);
console.log("\n== active devices by day they were added =="); for (const r of made) console.log(String(r.d).slice(0, 10), r.n);
if (email) {
  const u = (await q(`select id from e_user where lower(trim(data->>'email'))=$1`, [email]))[0];
  if (!u) console.log("\nno member", email);
  else {
    console.log("\n== " + email + " ==");
    for (const r of await q(`select data->>'active' a, data->>'device_label' d, data->>'invalid_reason' why, split_part(split_part(data->>'endpoint','//',2),'/',1) host, created_date from e_push_subscription where data->>'owner_user_id'=$1 order by created_date`, [u.id])) console.log(JSON.stringify(r));
    for (const r of await q(`select data from e_notification_setting where data->>'owner_user_id'=$1`, [u.id])) console.log("switches:", JSON.stringify(r.data));
    for (const r of await q(`select created_date, data->>'reason' reason, data->'old_value'->>'error' err from e_repair_log where data->>'timeframe'='PUSH' and data->>'run_id' like $1 order by created_date desc limit 8`, [`push:log:%`])) void r;
  }
}
await pool.end();
