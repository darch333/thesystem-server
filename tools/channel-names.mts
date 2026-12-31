// Show or rename a signal channel (the name is the trader's desk name).
// Usage: thesystem-run tools/channel-names.mts                 (list)
//        thesystem-run tools/channel-names.mts "Signals One" "Corvax"   (rename; matches the old name ignoring case)
import pg from "pg";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const [oldName, newName] = [process.argv[2], process.argv[3]];
const list = async () => (await pool.query(`select id, data->>'chat_id' as chat_id, data->>'name' as name from e_signal_channel order by created_date`)).rows;
if (oldName && newName) {
  const hit = (await list()).filter((r: any) => String(r.name || "").trim().toLowerCase() === oldName.trim().toLowerCase());
  if (hit.length !== 1) { console.log(`found ${hit.length} channels called "${oldName}" - nothing changed`); }
  else { await pool.query(`update e_signal_channel set data = data || $2::jsonb, updated_date = now() where id = $1`, [hit[0].id, JSON.stringify({ name: newName })]); console.log(`renamed "${oldName}" -> "${newName}"`); }
}
for (const r of await list()) console.log(`${r.chat_id}\t${r.name}`);
await pool.end();
