// Members with more than one notification-settings row: keeps the NEWEST row, removes the older copies. Dry run by default.
// Usage: thesystem-run tools/dedupe-notif-settings.mts [--apply]
import pg from "pg";
const apply = process.argv.includes("--apply");
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const rows = (await pool.query(`select id, data->>'owner_user_id' uid, coalesce(data->>'updated_at', updated_date::text) ts from e_notification_setting order by 2, 3 desc`)).rows;
const by = new Map<string, any[]>(); for (const r of rows) (by.get(r.uid) || by.set(r.uid, []).get(r.uid)!).push(r);
let members = 0, drop: string[] = [];
for (const [, list] of by) if (list.length > 1) { members++; drop.push(...list.slice(1).map((r) => r.id)); }
console.log(`settings rows: ${rows.length} | members with duplicates: ${members} | older copies to remove: ${drop.length}`);
if (apply && drop.length) { await pool.query(`delete from e_notification_setting where id = any($1::text[])`, [drop]); console.log("Removed. Newest row kept for each member."); }
else if (!apply) console.log("Dry run. Add --apply to remove the older copies.");
await pool.end();
