// Sets how old (in minutes) a signal may be for the auto-execution engine to still take it. Usage: thesystem-run tools/set-max-age.mts 3
import pg from "pg";
const n = Number(process.argv[2]);
if (!Number.isFinite(n) || n < 1 || n > 120) { console.error("give minutes between 1 and 120"); process.exit(2); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const r = await pool.query(`update e_auto_exec_setting set data = data || jsonb_build_object('max_signal_age_minutes', $1::int) returning data->>'max_signal_age_minutes' m`, [n]);
console.log("max signal age set to", r.rows.map((x) => x.m).join(","), "minutes");
await pool.end();
