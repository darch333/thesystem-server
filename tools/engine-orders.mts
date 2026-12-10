// Read-only: orders and signals of the last N minutes (default 90), so a double order can be traced. Usage: thesystem-run tools/engine-orders.mts [minutes]
import pg from "pg";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const m = Number(process.argv[2] || 90);
const o = await pool.query(`select created_date, data from e_auto_copy_order where created_date > now() - ($1 || ' minutes')::interval order by created_date`, [String(m)]);
console.log("orders:", o.rows.length);
for (const r of o.rows) { const d = r.data, s: Record<string, any> = {}; for (const [k, v] of Object.entries(d)) if (typeof v !== "object" && !/pass|secret|token|key/i.test(k)) s[k] = v; console.log(new Date(r.created_date).toISOString().slice(11, 19), JSON.stringify(s).slice(0, 420)); }
const g = await pool.query(`select created_date, id, data || jsonb_build_object('id', id) as data from e_signal where created_date > now() - ($1 || ' minutes')::interval order by created_date`, [String(m)]);
console.log("signals:", g.rows.length);
for (const r of g.rows) { const d = r.data, s: Record<string, any> = { id: r.data?.id }; for (const [k, v] of Object.entries(d)) if (typeof v !== "object" && !/pass|secret|token|key/i.test(k)) s[k] = typeof v === "string" ? v.slice(0, 300) : v; console.log(new Date(r.created_date).toISOString().slice(11, 19), JSON.stringify(s)); }
const e = await pool.query(`select created_date, data from e_auto_exec_order where created_date > now() - ($1 || ' minutes')::interval order by created_date`, [String(m)]);
console.log("ENGINE orders:", e.rows.length);
for (const r of e.rows) { const d = r.data, s: Record<string, any> = {}; for (const [k, v] of Object.entries(d)) if (typeof v !== "object" && !/pass|secret|token|key/i.test(k)) s[k] = typeof v === "string" ? v.slice(0, 200) : v; console.log(new Date(r.created_date).toISOString().slice(11, 19), JSON.stringify(s).slice(0, 500)); }
await pool.end();
