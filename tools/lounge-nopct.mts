// Read-only: why each monthly-board member has no gain %. Shows their stored account balance(s) and how old the last read is.
// Usage:  cd /opt/thesystem && sudo thesystem-run tools/lounge-nopct.mts <member-email>
import pg from "pg";
import { signToken } from "../server/auth.ts";
const email = (process.argv[2] || "").trim().toLowerCase();
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const u = await pool.query(`SELECT id FROM e_user WHERE lower(data->>'email')=$1`, [email]);
if (!u.rows[0]) { console.error("no member with that email"); process.exit(1); }
const token = signToken({ sub: u.rows[0].id }, process.env.JWT_SECRET!, 600);
const r = await fetch(`http://127.0.0.1:${process.env.PORT || "8080"}/api/apps/${process.env.APP_ID}/functions/loungeStats`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: "{}" });
const j: any = await r.json();
const rows: any[] = (j.monthly?.rows || []).filter((x: any) => x.profit_pct === null);
console.log(`monthly rows with no %: ${rows.length}`);
const tally: Record<string, number> = {};
for (const x of rows) {
  const a = await pool.query(`select data->>'mt5_login' as login, data->>'balance' as bal, data->>'active' as active, data->>'status' as status, data->>'last_error' as err, data->>'synced_at' as synced from e_fx_account where data->>'owner_user_id' = $1`, [x.user_id]);
  let why = "no account row";
  if (a.rows.length) {
    const bals = a.rows.map((q) => Number(q.bal));
    why = bals.every((b) => !Number.isFinite(b) || b <= 0) ? "balance missing or zero" : "balance below period profit";
  }
  tally[why] = (tally[why] || 0) + 1;
  const first = a.rows[0];
  const age = first?.synced ? Math.round((Date.now() - Number(first.synced)) / 3600000) + "h" : "never";
  console.log(`- ${x.name}: ${why}; balance ${first?.bal ?? "-"}; profit ${x.net_profit}; trades ${x.trades}; last read ${age}${first?.err ? "; " + String(first.err).slice(0, 50) : ""}`);
}
console.log("\nSummary:", JSON.stringify(tally));
await pool.end();
