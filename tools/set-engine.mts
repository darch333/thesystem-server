// Forces the auto-execution engine switch to OFF in this server's data. (Turning it on is done from the app's own admin switch, at a screen, on purpose.)
// Usage: thesystem-run tools/set-engine.mts off
import pg from "pg";
if (process.argv[2] !== "off") { console.error("only 'off' is supported here"); process.exit(2); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const r = await pool.query(`update e_auto_exec_setting set data = data || '{"state":"off"}'::jsonb returning data->>'state' s`);
console.log("engine switch rows set to off:", r.rowCount, r.rows.map((x) => x.s).join(","));
await pool.end();
