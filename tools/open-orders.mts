// Read-only: every Autocopier order still marked queued/sent with no close time, grouped by member, with its age.
// These are what stop the leaderboard from refreshing a member's broker session. Usage: thesystem-run tools/open-orders.mts
import pg from "pg";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const o = await pool.query(`select o.created_date, o.data, u.data->>'email' as email from e_auto_copy_order o left join e_user u on u.id = o.data->>'owner_user_id' where o.data->>'status' in ('queued','sent') and (o.data->>'closed_at') is null order by o.created_date`);
console.log("open orders:", o.rows.length);
const by: Record<string, any[]> = {};
for (const r of o.rows) (by[r.email || "?"] ||= []).push(r);
for (const [email, rows] of Object.entries(by).sort((a, b) => b[1].length - a[1].length)) {
  const oldest = Math.max(...rows.map((r) => Date.now() - new Date(r.created_date).getTime()));
  console.log(`${String(email).split("@")[0]}: ${rows.length} open, oldest ${Math.round(oldest / 3600000)}h  ${rows.slice(0, 2).map((r) => `${r.data.pair || ""} ${r.data.direction || ""} ${r.data.status}`).join(" | ")}`);
}
await pool.end();
