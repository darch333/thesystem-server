// Read-only: how many members are on trial / paid / exempt / locked (trial over, nothing paid), plus a few example emails of each.
// Usage: thesystem-run tools/paywall-check.mts
import pg from "pg";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const rows = (await pool.query(`select u.id, u.data->>'email' email, b.data bd from e_user u left join e_billing_account b on b.data->>'user_id' = u.id`)).rows;
const now = Date.now(); const live = (v: any) => Number.isFinite(Date.parse(String(v || ""))) && Date.parse(String(v)) > now;
const g: Record<string, string[]> = { owner: [], exempt: [], paid: [], grace: [], trial: [], locked: [], "no record yet": [] };
for (const r of rows) {
  const b = r.bd; const k = r.id === "6a74f2003f7b0b8c2e11b5c6" ? "owner" : !b ? "no record yet" : b.exempt === true ? "exempt" : live(b.paid_until) ? "paid" : live(b.grace_until) ? "grace" : live(b.trial_ends_at) ? "trial" : "locked";
  g[k].push(r.email);
}
console.log("BILLING_ENFORCE =", JSON.stringify(process.env.BILLING_ENFORCE || ""));
for (const [k, v] of Object.entries(g)) console.log(k.padEnd(14), String(v.length).padStart(4), "  e.g.", v.slice(0, 2).join(", "));
await pool.end();
