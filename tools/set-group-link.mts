// Sets (or clears) one group's OWN link. Blank means the group uses the system's link.
// Usage:  thesystem-run tools/set-group-link.mts <access-code> challenge|autocopier <https-link | clear>
import pg from "pg";
const [code, kind, url] = process.argv.slice(2);
const field = kind === "challenge" ? "challenge_url" : kind === "autocopier" ? "autocopier_url" : "";
if (!code || !field || !url) { console.error("usage: set-group-link.mts <access-code> challenge|autocopier <https-link|clear>"); process.exit(2); }
let value = "";
if (url !== "clear") { try { const u = new URL(url); if (!/^https?:$/.test(u.protocol)) throw 0; value = u.toString(); } catch { console.error("That is not a full link."); process.exit(2); } }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const key = code.trim().toLowerCase();
const r = await pool.query(`SELECT id, data->>'name' AS name FROM e_group WHERE lower(data->>'code')=$1 OR lower(data->>'code_key')=$1 OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(data->'extra_codes','[]'::jsonb)) x WHERE lower(x::text) LIKE '%'||$1||'%')`, [key]);
if (r.rows.length !== 1) { console.error(r.rows.length ? "More than one group matches that code." : "No group has that access code yet. Create the group first."); await pool.end(); process.exit(1); }
await pool.query(`UPDATE e_group SET data = data || jsonb_build_object($2::text, $3::text) WHERE id=$1`, [r.rows[0].id, field, value]);
console.log(`${r.rows[0].name}: ${field} is now ${value || "(blank, uses the system link)"}`);
await pool.end();
