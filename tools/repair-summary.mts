// Read-only: runs the repairConnections PREVIEW as a named admin and prints a compact summary (counts, who, what it would do, why skipped).
// Usage: thesystem-run tools/repair-summary.mts <admin-email>
import pg from "pg";
import { signToken } from "../server/auth.ts";
const email = (process.argv[2] || "").trim().toLowerCase(); if (!email) { console.error("usage: repair-summary.mts <admin-email>"); process.exit(2); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const u = await pool.query(`SELECT id FROM e_user WHERE lower(data->>'email')=$1`, [email]); await pool.end();
if (!u.rows[0]) { console.error("no member with that email"); process.exit(1); }
const token = signToken({ sub: u.rows[0].id }, process.env.JWT_SECRET!, 600);
const r = await fetch(`http://127.0.0.1:${process.env.PORT || "8080"}/api/apps/${process.env.APP_ID}/functions/repairConnections`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ mode: "preview" }) });
const d: any = await r.json().catch(() => ({}));
console.log("HTTP", r.status, "counts:", JSON.stringify(d.counts), "batch:", JSON.stringify(d.batch), "cap:", JSON.stringify(d.cap));
const rows: any[] = d.rows || [];
const tally = (k: (x: any) => string) => Object.entries(rows.reduce((a: any, x) => ((a[k(x)] = (a[k(x)] || 0) + 1), a), {})).map(([a, b]) => `  ${b}  ${a}`).join("\n");
console.log(`\nrows: ${rows.length}\n-- by action --\n${tally((x) => String(x.action))}\n-- by skip reason --\n${tally((x) => String(x.skip_reason))}\n-- by last error --\n${tally((x) => String(x.last_error).slice(0, 70))}`);
console.log("\n-- rows that WOULD be attempted (kind | name | stuck days | action) --");
for (const x of rows.filter((x) => !x.skip_reason)) console.log(`${String(x.kind).padEnd(8)} ${String(x.name).slice(0, 26).padEnd(26)} ${String(Math.round(x.stuck_ms / 864e5)).padStart(3)}d  ${x.action}`);
