// Asks the AI one tiny question through the server's own AI route, to prove the key and setting work. Costs a fraction of a cent.
// Usage:  thesystem-run tools/ai-test.mts
import pg from "pg";
import { signToken } from "../server/auth.ts";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const uid = (await pool.query(`select data->>'owner_user_id' id from e_fx_account where data->>'mt5_login'='1610132509' limit 1`)).rows[0]?.id; await pool.end();
const token = signToken({ sub: uid }, process.env.JWT_SECRET!, 300);
const r = await fetch(`http://127.0.0.1:${process.env.PORT || "8080"}/api/apps/${process.env.APP_ID}/integration-endpoints/Core/InvokeLLM`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ prompt: "Reply with exactly: AI online" }) });
console.log("HTTP", r.status, (await r.text()).slice(0, 200));
