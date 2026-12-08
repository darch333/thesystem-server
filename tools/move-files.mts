// Moves the files members and the app keep on Base44 (profile pictures, uploads, images, videos) onto this server.
//
//   tsx tools/move-files.mts            -> REPORT ONLY: counts what is out there, changes nothing
//   tsx tools/move-files.mts --do       -> downloads each file, saves it here, and points the records at the new copy
//
// Safe by design: it only ever READS from Base44's public file addresses, it never changes Base44, a file that fails to
// download is left pointing at the old address, and every change is written to moved-files.json (old -> new) so it can be undone.
// New addresses are relative (/files/public/...), so they keep working when the site's domain changes at cutover.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const DO = process.argv.includes("--do");
const APP = process.env.OLD_APP_ID || "6a74f2003f7b0b8c2e11b5c5";
const FILES = path.join(process.env.FILES_DIR || "/var/lib/thesystem/files", "public");
const MAP = path.join(path.dirname(FILES), "moved-files.json");
const MAX_BYTES = 300 * 1024 * 1024;
const RX = new RegExp(`https://(?:media\\.base44\\.com/[A-Za-z0-9_/.%~+-]+|base44\\.app/api/apps/${APP}/files/[A-Za-z0-9_/.%~+-]+)`, "g");

if (process.argv.includes("--static")) {
  // The images and videos built into the front end: same list and same local names the front-end build uses.
  const list = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), "static-media.txt"), "utf8").split("\n").map((x) => x.trim()).filter(Boolean);
  const localName = (u: string) => { const e = path.extname(new URL(u).pathname).toLowerCase(); return `static-${crypto.createHash("sha256").update(u).digest("hex").slice(0, 16)}${/^\.[a-z0-9]{1,5}$/.test(e) ? e : ""}`; };
  console.log(`Front-end files on Base44: ${list.length}`);
  if (!DO) { console.log("Report only. Run again with --static --do to download them."); process.exit(0); }
  fs.mkdirSync(FILES, { recursive: true }); let ok = 0, bad = 0, mb = 0;
  for (const u of list) {
    const dest = path.join(FILES, localName(u)); if (fs.existsSync(dest) && fs.statSync(dest).size > 0) { ok++; continue; }
    try { const r = await fetch(u, { signal: AbortSignal.timeout(180000) }); if (!r.ok) throw new Error(`HTTP ${r.status}`); const b = Buffer.from(await r.arrayBuffer()); if (!b.length || b.length > MAX_BYTES) throw new Error("bad size"); fs.writeFileSync(dest, b); ok++; mb += b.length / 1048576; }
    catch (e: any) { bad++; console.log(`  FAILED  ${u.slice(0, 100)}  (${e.message})`); }
  }
  console.log(`Saved ${ok}, failed ${bad}, ${mb.toFixed(1)} MB downloaded.`); process.exit(bad ? 1 : 0);
}
const pg = (await import("pg")).default; const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const tables = (await pool.query(`SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name LIKE 'e\\_%' ESCAPE '\\' ORDER BY 1`)).rows.map((r) => r.table_name as string);
const found = new Map<string, Map<string, number>>(); // url -> table -> rows
for (const t of tables) {
  const rows = (await pool.query(`SELECT data::text AS d FROM ${t} WHERE data::text LIKE '%base44.com/%' OR data::text LIKE '%base44.app/api/apps/%'`)).rows;
  for (const r of rows) for (const u of new Set<string>(String(r.d).match(RX) || [])) {
    if (!found.has(u)) found.set(u, new Map()); const m = found.get(u)!; m.set(t, (m.get(t) || 0) + 1);
  }
}
const perTable = new Map<string, number>(); for (const m of found.values()) for (const [t, n] of m) perTable.set(t, (perTable.get(t) || 0) + n);
console.log(`Files on Base44 still referenced by records: ${found.size}`);
for (const [t, n] of [...perTable].sort((a, b) => b[1] - a[1])) console.log(`  ${t.replace(/^e_/, "")}: ${n} record(s)`);
if (!DO) { console.log("\nReport only. Nothing was changed. Run again with --do to move them."); await pool.end(); process.exit(0); }

fs.mkdirSync(FILES, { recursive: true });
const moved: Record<string, string> = fs.existsSync(MAP) ? JSON.parse(fs.readFileSync(MAP, "utf8")) : {};
let ok = 0, failed = 0, bytes = 0, i = 0;
for (const [url, where] of found) {
  i++;
  if (moved[url]) { /* downloaded earlier: just make sure the records point at it */ }
  else {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(120000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const len = Number(r.headers.get("content-length") || 0); if (len > MAX_BYTES) throw new Error("file too large");
      const buf = Buffer.from(await r.arrayBuffer()); if (buf.length > MAX_BYTES) throw new Error("file too large"); if (!buf.length) throw new Error("empty file");
      const ext = (path.extname(new URL(url).pathname).toLowerCase().match(/^\.[a-z0-9]{1,5}$/) || [""])[0];
      const name = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 32) + ext;
      fs.writeFileSync(path.join(FILES, name), buf); moved[url] = `/files/public/${name}`; bytes += buf.length;
      fs.writeFileSync(MAP, JSON.stringify(moved, null, 1));
    } catch (e: any) { failed++; console.log(`  FAILED  ${url.slice(0, 90)}  (${e.message}) - left as it was`); continue; }
  }
  for (const t of where.keys()) await pool.query(`UPDATE ${t} SET data = replace(data::text, $1, $2)::jsonb WHERE data::text LIKE '%' || $1 || '%'`, [url, moved[url]]);
  ok++; if (i % 25 === 0) console.log(`  ${i}/${found.size} done`);
}
console.log(`\nMoved ${ok} file(s), ${failed} failed, ${(bytes / 1048576).toFixed(1)} MB downloaded. Undo list: ${MAP}`);
await pool.end();
