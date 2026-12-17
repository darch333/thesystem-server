// Sets up a partner's private signal channel on her group: her Telegram chat feeds ONLY the members who signed up with her code,
// tagged with her name. Her clients also keep receiving the normal signals. Safe to re-run.
// Usage: cd /opt/thesystem && sudo thesystem-run tools/partner-setup.mts <her-access-code> <telegram-chat-id> "<tag name>"
import pg from "pg";
const [code, chat, tag] = process.argv.slice(2);
if (!code || !chat || !tag || !/^-?\d+$/.test(chat)) { console.error('usage: partner-setup.mts <access-code> <telegram-chat-id (like -1001234567890)> "<tag name>"'); process.exit(2); }
const OWNER = "6a74f2003f7b0b8c2e11b5c6";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const key = code.trim().toLowerCase();
const g = await pool.query(`SELECT id, data FROM e_group WHERE lower(data->>'code')=$1 OR lower(data->>'code_key')=$1 OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(data->'extra_codes','[]'::jsonb)) x WHERE lower(x::text) LIKE '%'||$1||'%')`, [key]);
if (g.rows.length !== 1) { console.error(g.rows.length ? "More than one group matches that code." : "No group has that access code. Create her group (with her code) first."); process.exit(1); }
const grp = g.rows[0];
const clash = await pool.query(`SELECT data->>'name' n FROM e_group WHERE data->>'telegram_chat_id'=$1 AND id<>$2`, [chat, grp.id]);
if (clash.rows[0]) { console.error(`That chat is already the chat of group "${clash.rows[0].n}". Nothing changed.`); process.exit(1); }
// the normal channels = what the owner's own groups tick
const own = await pool.query(`SELECT data FROM e_group WHERE data->>'admin_user'=$1`, [OWNER]);
const normal = new Set<string>();
for (const r of own.rows) { const d = r.data; const t = Array.isArray(d.signal_channels) ? d.signal_channels : d.telegram_chat_id ? [d.telegram_chat_id] : []; for (const c of t) if (c) normal.add(String(c)); }
normal.delete(chat);
const ticks = [...normal, chat];
await pool.query(`INSERT INTO e_signal_channel(id, data, created_date, updated_date) SELECT gen_random_uuid()::text, jsonb_build_object('chat_id', $1::text, 'name', $2::text), now(), now() WHERE NOT EXISTS (SELECT 1 FROM e_signal_channel WHERE data->>'chat_id'=$1)`, [chat, tag]);
await pool.query(`UPDATE e_group SET data = data || jsonb_build_object('telegram_chat_id', $2::text, 'exclusive_signals', true, 'partner_tag', $3::text, 'signal_channels', $4::jsonb), updated_date = now() WHERE id=$1`, [grp.id, chat, tag, JSON.stringify(ticks)]);
console.log(`Group "${grp.data.name}" now: private chat ${chat}, tag "${tag}", receives ${ticks.length} channel(s) (the normal ones plus hers).`);
console.log("Her signals are visible only to members approved under her code, her, the owner and staff. The owner's auto-copier ignores them.");
await pool.end();
