// Shows which member owns a broker login and what kind of account it is. Read-only. Prints no passwords or keys.
// Usage:  thesystem-run tools/find-account.mts 1610132509
import pg from "pg";
const login = process.argv[2]; if (!login) { console.error("usage: find-account.mts <login>"); process.exit(2); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const t = await pool.query(`select table_name from information_schema.tables where table_schema='public' and table_name ~ '^e_(fx|trade|mt)'`);
console.log("tables:", t.rows.map((r) => r.table_name).join(", "));
for (const { table_name } of t.rows) {
  const r = await pool.query(`select data from ${table_name} where data::text like $1 limit 3`, [`%${login}%`]);
  for (const row of r.rows) {
    const d = row.data, safe: Record<string, any> = {};
    for (const [k, v] of Object.entries(d)) if (!/pass|secret|token|key|cipher|enc/i.test(k) && typeof v !== "object") safe[k] = v;
    console.log(table_name, JSON.stringify(safe).slice(0, 700));
  }
}
await pool.end();
