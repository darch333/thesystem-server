// Rehearsal copy only: forgets the saved broker session ids of every account whose MT5 login is NOT on the allowed list (FX_ALLOWED_LOGINS),
// so the price feed can only ever pick an allowed account's session. Those ids belong to the live Base44 engine's accounts anyway.
// Touches this server's own database only, never Base44 or FXRelayer. Run:  thesystem-run tools/keep-only-allowed-sessions.mts
import fs from "node:fs"; import path from "node:path"; import pg from "pg";
const root = path.resolve(new URL("..", import.meta.url).pathname);
const meta = JSON.parse(fs.readFileSync(path.join(root, "db/entities.json"), "utf8"));
const allowed = (process.env.FX_ALLOWED_LOGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
if (!allowed.length) { console.error("FX_ALLOWED_LOGINS is empty - nothing to keep. Stopping so no account is touched."); process.exit(1); }
if (process.env.LIVE_MODE === "true") { console.error("LIVE_MODE is on - refusing to run."); process.exit(1); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
for (const ent of ["FxAccount", "MTAccessRequest"]) {
  const t = meta[ent]?.table; if (!t) { console.log(`${ent}: no such table, skipped`); continue; }
  const r = await pool.query(`UPDATE ${t} SET data = data - 'fx_session_id' WHERE coalesce(data->>'fx_session_id','') <> '' AND NOT (coalesce(data->>'mt5_login','') = ANY($1))`, [allowed]);
  const k = await pool.query(`SELECT count(*)::int AS n FROM ${t} WHERE coalesce(data->>'fx_session_id','') <> ''`);
  console.log(`${ent}: cleared ${r.rowCount} saved session ids; ${k.rows[0].n} left (allowed logins only)`);
}
await pool.end();
