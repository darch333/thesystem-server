// Read-only: is the auto-execution engine switched on in THIS server's data, and which account would it trade?
// Prints the broker server name and the last 3 digits of the login; never the password. Usage: thesystem-run tools/engine-state.mts
import pg from "pg";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const s = await pool.query(`select data from e_auto_exec_setting`);
console.log("setting rows:", s.rows.length);
for (const r of s.rows) { const d = r.data, safe: Record<string, any> = {}; for (const [k, v] of Object.entries(d)) if (typeof v !== "object" && !/pass|secret|token|key/i.test(k)) safe[k] = v; console.log(JSON.stringify(safe).slice(0, 900)); }
const login = String(process.env.AUTOCOPIER_MT5_LOGIN || ""); console.log("engine account: login ends …" + login.slice(-3), "| length", login.length, "| server:", process.env.AUTOCOPIER_MT5_SERVER);
const o = await pool.query(`select data->>'status' s, count(*)::int n, max(created_date) last from e_auto_copy_order group by 1 order by 2 desc`);
for (const r of o.rows) console.log("orders", r.s, r.n, "last", r.last);
const w = await pool.query(`select count(*)::int n from e_auto_copy_order where created_date > now() - interval '3 days'`); console.log("orders in the last 3 days:", w.rows[0].n);
await pool.end();
