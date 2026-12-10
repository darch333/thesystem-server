// Sets (or clears) the 10x challenge link on EVERY group whose name contains the given word (case-insensitive).
// Usage: thesystem-run tools/set-link-by-name.mts <word> <https-link | clear>
import pg from "pg";
const [word, url] = process.argv.slice(2);
if (!word || !url) { console.error("usage: set-link-by-name.mts <word> <https-link|clear>"); process.exit(2); }
let value = ""; if (url !== "clear") { try { const u = new URL(url); if (!/^https?:$/.test(u.protocol)) throw 0; value = u.toString(); } catch { console.error("That is not a full link."); process.exit(2); } }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const r = await pool.query(`UPDATE e_group SET data = data || jsonb_build_object('challenge_url',$2::text) WHERE lower(data->>'name') LIKE '%'||lower($1)||'%' RETURNING data->>'name' name`, [word, value]);
console.log(r.rows.length ? r.rows.map((x) => `${x.name}: 10x link ${value ? "set" : "cleared"}`).join("\n") : "No group has that word in its name.");
await pool.end();
