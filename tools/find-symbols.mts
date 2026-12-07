// Lists the broker's instruments whose name contains the given text (read-only, from this server's own database).
// Usage:  thesystem-run tools/find-symbols.mts NAS US100 USTEC
import pg from "pg";
const pats = process.argv.slice(2).map((s) => s.toUpperCase());
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
for (const p of pats) {
  const r = await pool.query(`SELECT data->>'name' AS name, data->>'klass' AS klass, data->>'internal_symbol' AS internal, data->>'description' AS d FROM e_broker_symbol WHERE upper(data->>'name') LIKE $1 ORDER BY 1 LIMIT 25`, [`%${p}%`]);
  console.log(`${p}: ${r.rows.length ? r.rows.map((x) => `${x.name}[${x.klass}${x.internal ? "→" + x.internal : ""}] ${String(x.d || "").slice(0, 28)}`).join(" | ") : "none"}`);
}
await pool.end();
