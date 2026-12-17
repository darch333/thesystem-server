// Read-only check of the normal (Traders Lounge) leaderboard: freshness, then each top row against the raw journal.
// Usage:  cd /opt/thesystem && sudo thesystem-run tools/lounge-check.mts <member-email> [weekly|monthly]
import pg from "pg";
import { signToken } from "../server/auth.ts";
const email = (process.argv[2] || "").trim().toLowerCase();
const which = process.argv[3] === "monthly" ? "monthly" : "weekly";
if (!email) { console.error("usage: lounge-check.mts <member-email> [weekly|monthly]"); process.exit(2); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const u = await pool.query(`SELECT id FROM e_user WHERE lower(data->>'email')=$1`, [email]);
if (!u.rows[0]) { console.error("no member with that email"); process.exit(1); }
const token = signToken({ sub: u.rows[0].id }, process.env.JWT_SECRET!, 600);
const t0 = Date.now();
const r = await fetch(`http://127.0.0.1:${process.env.PORT || "8080"}/api/apps/${process.env.APP_ID}/functions/loungeStats`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: "{}" });
const j: any = await r.json().catch(() => ({}));
if (!r.ok) { console.log(`HTTP ${r.status}: ${j.error || "failed"}`); process.exit(1); }
console.log(`Answered in ${Date.now() - t0} ms`);
const b = j[which];
console.log(`${which} board: ${b.label || ""}`);
console.log(`Built ${String(j.generated_at).slice(0, 19)}  window ${new Date(b.starts_ms).toISOString().slice(0, 16)} to ${new Date(b.ends_ms).toISOString().slice(0, 16)}`);
const rows: any[] = b.rows || [];
console.log(`Traders on board: ${rows.length}   with no % (no balance): ${rows.filter((x) => x.profit_pct === null).length}`);
console.log(`Total trades counted: ${rows.reduce((s, x) => s + x.trades, 0)}  net profit: ${rows.reduce((s, x) => s + x.net_profit, 0).toFixed(2)}`);
const odd = rows.filter((x) => x.profit_pct !== null && Math.abs(x.profit_pct) > 100);
console.log(`Rows with a gain over +-100%: ${odd.length}`);
console.log(`\nTop 10 vs raw journal (journal only; broker history is a second source so board >= journal is normal):`);
for (const x of rows.slice(0, 10)) {
  const q = await pool.query(
    `select count(*)::int as n, coalesce(sum((data->>'profit')::numeric),0)::float as p from e_trade_journal
     where coalesce(data->>'owner_user_id', data->>'created_by_id') = $1 and (data->>'profit') is not null
       and coalesce(data->>'placed_at', data->>'closed_at', (data->>'trade_date')||'T12:00:00Z')::timestamptz >= $2 and coalesce(data->>'placed_at', data->>'closed_at', (data->>'trade_date')||'T12:00:00Z')::timestamptz < $3`,
    [x.user_id, new Date(b.starts_ms), new Date(b.ends_ms)]).catch(() => ({ rows: [{ n: "?", p: "?" }] }));
  const jr = q.rows[0];
  console.log(`${x.rank}. ${x.name}  ${x.profit_pct}%  trades ${x.trades} (journal ${jr.n})  net ${x.net_profit} (journal ${typeof jr.p === "number" ? jr.p.toFixed(2) : jr.p})  size ${x.account_size}  win ${x.win_rate}%`);
}
await pool.end();
