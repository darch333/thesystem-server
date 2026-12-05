// Proves MT_ACCESS_ENC_KEY is the right key: tries to decrypt every stored MT5 password and counts successes.
// Prints counts only. It never prints, logs or stores a decrypted value, and it changes nothing.
// Usage:  thesystem-run tools/verify-enc-key.mts
import fs from "node:fs";
import pg from "pg";
import { deriveKey, decryptText } from "../app/shared/mtaccess/crypto.ts";

const secret = process.env.MT_ACCESS_ENC_KEY;
if (!secret) { console.error("MT_ACCESS_ENC_KEY is not set."); process.exit(2); }
const key = await deriveKey(secret);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const meta = JSON.parse(fs.readFileSync(new URL("../db/entities.json", import.meta.url), "utf8"));
const targets: [string, string, string][] = ([
  ["FxAccount", "mt5_password"], ["MTAccessRequest", "mt5_password"], ["AutoCopyAccount", "mt5_password"], ["Challenge", "mt5_password"],
  ["AutoExecAccount", "login_enc"], ["AutoExecAccount", "password_enc"], ["AutoExecAccount", "server_enc"],
] as [string, string][]).map(([e, f]) => [e, meta[e].table, f]);
let bad = 0;
for (const [name, table, field] of targets) {
  const rows = (await pool.query(`SELECT data->>'${field}' AS v FROM ${table} WHERE coalesce(data->>'${field}','') <> ''`)).rows;
  let ok = 0, fail = 0, empty = 0;
  for (const r of rows) {
    try { const p = await decryptText(key, String(r.v)); if (p && p.length) ok++; else empty++; } catch { fail++; }
  }
  if (fail) bad++;
  console.log(`${(name + "." + field).padEnd(32)} stored ${String(rows.length).padStart(4)}   decrypt ok ${String(ok).padStart(4)}   failed ${String(fail).padStart(3)}${empty ? `   empty ${empty}` : ""}`);
}
await pool.end();
console.log(bad ? "\nSOME FAILED: the key is wrong or those values were stored differently." : "\nEvery stored password decrypts with this key.");
process.exit(bad ? 1 : 0);
