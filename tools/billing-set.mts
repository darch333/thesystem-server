// Billing helper for testing and support. Only touches the BillingAccount row of ONE member.
// Usage: thesystem-run tools/billing-set.mts <email> show|expire|reset|exempt|unexempt
//   expire  = trial over, nothing paid (paywall shows)   reset = fresh 14 day trial   exempt = never billed
import pg from "pg";
const email = (process.argv[2] || "").toLowerCase(); const act = process.argv[3] || "show";
if (!email) { console.error("usage: billing-set.mts <email> show|expire|reset|exempt|unexempt"); process.exit(2); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const u = await pool.query(`select id from e_user where lower(data->>'email') = $1`, [email]);
if (!u.rows[0]) { console.log("no such user"); process.exit(1); }
const id = u.rows[0].id;
let r = await pool.query(`select id, data from e_billing_account where data->>'user_id' = $1`, [id]);
const iso = (ms: number) => new Date(Date.now() + ms).toISOString();
if (act !== "show") {
  const patch: any = act === "expire" ? { trial_ends_at: iso(-1000), paid_until: null, grace_until: null, status: "expired" }
    : act === "reset" ? { trial_ends_at: iso(14 * 864e5), paid_until: null, grace_until: null, status: "trialing" }
    : act === "exempt" ? { exempt: true } : act === "unexempt" ? { exempt: false } : null;
  if (!patch) { console.error("unknown action"); process.exit(2); }
  if (r.rows[0]) await pool.query(`update e_billing_account set data = data || $2::jsonb, updated_date = now() where id = $1`, [r.rows[0].id, JSON.stringify(patch)]);
  else await pool.query(`insert into e_billing_account (id, data) values (gen_random_uuid()::text, $1::jsonb)`, [JSON.stringify({ user_id: id, ...patch })]);
  r = await pool.query(`select id, data from e_billing_account where data->>'user_id' = $1`, [id]);
}
console.log(r.rows[0] ? JSON.stringify(r.rows[0].data) : "no billing record yet");
await pool.end();
