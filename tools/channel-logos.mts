// Saves every signal channel's Telegram picture as web/dist/assets/traders/c<chat digits>.jpg and lists each desk name.
// Usage: thesystem-run tools/channel-logos.mts
import pg from "pg";
import fs from "node:fs";
const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) { console.log("TELEGRAM_BOT_TOKEN is not set for this run"); process.exit(1); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const ids = new Set<string>();
for (const r of (await pool.query(`select distinct data->>'origin_chat_id' as c from e_signal where data->>'origin_chat_id' is not null`)).rows) ids.add(String(r.c));
for (const r of (await pool.query(`select data->>'chat_id' as c from e_signal_channel`)).rows) if (r.c) ids.add(String(r.c));
const dir = new URL("../web/dist/assets/traders/", import.meta.url).pathname; fs.mkdirSync(dir, { recursive: true });
const api = async (m: string, body: any) => (await fetch(`https://api.telegram.org/bot${token}/${m}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json().catch(() => null) as any;
for (const id of ids) {
  const g = await api("getChat", { chat_id: id });
  const title = g?.result?.title || g?.result?.username || "?";
  const fid = g?.result?.photo?.big_file_id;
  let saved = "no picture on Telegram";
  if (fid) {
    const f = await api("getFile", { file_id: fid });
    const path = f?.result?.file_path;
    if (path) {
      const img = await fetch(`https://api.telegram.org/file/bot${token}/${path}`);
      if (img.ok) { fs.writeFileSync(`${dir}c${id.replace(/[^0-9]/g, "")}.jpg`, Buffer.from(await img.arrayBuffer())); saved = "logo saved"; }
    }
  }
  console.log(`${id}\t${title}\t${saved}`);
}
await pool.end();
