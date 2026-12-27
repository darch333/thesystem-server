// Ends the free trial for everyone who already has an account, so existing members see the paywall now.
// New sign-ups after this still get their 14-day trial (their billing record is created when they first open the app).
// Never touches: members who have paid (paid_until in the future) or have a Stripe subscription, or members marked exempt.
// Staff (admins, IBs, group owners) stay exempt anyway: that is decided when they open the app, not stored here.
// Usage: thesystem-run tools/expire-existing-trials.mts            (dry run, changes nothing)
//        thesystem-run tools/expire-existing-trials.mts --apply
import pg from "pg";
const apply = process.argv.includes("--apply");
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const q = async (s: string, a: any[] = []) => (await pool.query(s, a)).rows;
const now = Date.now(), past = new Date(now - 1000).toISOString();
const users = await q(`select id, data->>'email' email from e_user`);
const recs = new Map((await q(`select id, data from e_billing_account`)).map((r) => [String(r.data.user_id), r]));
let create = 0, patch = 0, paid = 0, exempt = 0, already = 0;
for (const u of users) {
  const r = recs.get(u.id);
  if (!r) { create++; if (apply) await pool.query(`insert into e_billing_account (id, data) values (gen_random_uuid()::text, $1::jsonb)`, [JSON.stringify({ user_id: u.id, status: "expired", trial_ends_at: past })]); continue; }
  const d = r.data;
  if (d.exempt === true) { exempt++; continue; }
  if (d.stripe_subscription_id || Date.parse(d.paid_until || "") > now) { paid++; continue; }
  if (Date.parse(d.trial_ends_at || "") <= now && d.status === "expired") { already++; continue; }
  patch++; if (apply) await pool.query(`update e_billing_account set data = data || $2::jsonb, updated_date = now() where id = $1`, [r.id, JSON.stringify({ status: "expired", trial_ends_at: past, grace_until: null })]);
}
console.log(`${users.length} accounts | trial ended for ${create} new records + ${patch} existing records | already expired ${already} | paid/subscribed (untouched) ${paid} | exempt (untouched) ${exempt}`);
console.log(apply ? "APPLIED. Existing members now see the paywall (admins, IBs and group owners excepted)." : "Dry run, nothing changed. Add --apply to do it.");
await pool.end();
