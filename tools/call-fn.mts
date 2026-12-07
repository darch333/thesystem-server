// Calls one backend function on THIS server as a named member and prints the answer (first 800 characters).
// Nothing is shown that is secret: the sign-in token is made and used inside this tool and never printed.
// Usage:  thesystem-run tools/call-fn.mts <member-email> <functionName> [name=value ...]   (or one JSON argument)
// Uses DATABASE_URL, JWT_SECRET and PORT from the environment. Still obeys safe mode like any other call.
import pg from "pg";
import { signToken } from "../server/auth.ts";
const [email, fn, ...rest] = process.argv.slice(2);
// The body is either one JSON argument, or plain words like  symbol=EURUSD slots=300  (easier to type in PowerShell).
const bodyArg = !rest.length ? "" : rest[0].trim().startsWith("{") ? rest[0]
  : JSON.stringify(Object.fromEntries(rest.map((kv) => { const i = kv.indexOf("="); const k = kv.slice(0, i), v = kv.slice(i + 1); if (k === "symbols" || k === "timeframes") return [k, v.split(",").filter(Boolean)]; return [k, v !== "" && !isNaN(Number(v)) ? Number(v) : v === "true" ? true : v === "false" ? false : v]; })));
if (!email || !fn) { console.error("usage: call-fn.mts <member-email> <functionName> [json-body]"); process.exit(2); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const u = await pool.query(`SELECT id FROM e_user WHERE lower(data->>'email')=$1`, [email.trim().toLowerCase()]);
await pool.end();
if (!u.rows[0]) { console.error("no member with that email"); process.exit(1); }
const token = signToken({ sub: u.rows[0].id }, process.env.JWT_SECRET!, 600);
const port = process.env.PORT || "8080", app = process.env.APP_ID;
const r = await fetch(`http://127.0.0.1:${port}/api/apps/${app}/functions/${fn}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: bodyArg || "{}" });
const t = await r.text();
console.log(`${fn}: HTTP ${r.status}\n${t.slice(0, 800)}${t.length > 800 ? " …(" + t.length + " chars)" : ""}`);
