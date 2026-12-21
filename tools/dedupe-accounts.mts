// Duplicate MT5 account records (same member, same login + server). Dry run by default; --apply deletes the extras.
// Keeps: connected over error, then active, then newest. Prints logins masked to last 3 digits. Never touches the engine / LIVE TESTING account (login 36341648).
// Usage: thesystem-run tools/dedupe-accounts.mts [--apply]
import pg from "pg";
const apply = process.argv.includes("--apply");
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const r = await pool.query(`select id, created_date, data from e_fx_account where coalesce(data->>'mt5_login','') <> '' and data->>'mt5_login' <> '36341648'`);
const groups = new Map<string, any[]>();
for (const x of r.rows) { const k = `${x.data.owner_user_id}|${x.data.mt5_login}|${String(x.data.mt5_server).toLowerCase()}`; (groups.get(k) || groups.set(k, []).get(k)!).push(x); }
let del = 0, sets = 0;
for (const [k, rows] of groups) {
  if (rows.length < 2) continue;
  sets++;
  const score = (x: any) => (x.data.status === "connected" ? 4 : 0) + (x.data.active ? 2 : 0);
  rows.sort((a, b) => score(b) - score(a) || +new Date(b.created_date) - +new Date(a.created_date));
  const keep = rows[0], drop = rows.slice(1);
  console.log(`…${k.split("|")[1].slice(-3)} ${k.split("|")[2]}: ${rows.length} copies, keeping ${keep.data.status}${keep.data.active ? "/active" : ""}, removing ${drop.length}`);
  for (const d of drop) {
    del++;
    if (apply) {
      if (d.data.active && !keep.data.active) await pool.query(`update e_fx_account set data = data || '{"active":true}'::jsonb where id=$1`, [keep.id]);
      await pool.query(`delete from e_fx_account where id=$1`, [d.id]);
    }
  }
}
console.log(`\n${sets} accounts with copies, ${del} extra records ${apply ? "DELETED" : "would be deleted (dry run — add --apply)"}`);
await pool.end();
