// Read-only: the summary row the last Repair press saved (counts, why it stopped, relay session counts). No names, no secrets.
// Usage: thesystem-run tools/repair-last.mts
import pg from "pg";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const r = await pool.query(`select data from e_runtime_cache where data->>'key' = 'repair:last' limit 1`);
const raw = r.rows[0]?.data?.payload; await pool.end();
if (!raw) { console.log("no saved summary"); process.exit(0); }
console.log(JSON.stringify(JSON.parse(raw), null, 2));
