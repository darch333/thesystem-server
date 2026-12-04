// Real candle history, imported from your export and read back through the new data layer by the app's own reader.
import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";
import { importCsv } from "../tools/import-csv.mts";
import { entities } from "./store.ts";

const R = "/home/claude/thesystem-server/app";
const { loadInstrumentFramesStored } = await import(`${R}/shared/market/readSeries.ts`);
const CSV = process.env.SUBSET_CSV!, BASE = process.env.BASE!;
let bad = 0; const t = (n: string, ok: boolean, x?: any) => { if (!ok) bad++; console.log(ok ? "ok  " : "FAIL", n, ok ? "" : JSON.stringify(x)?.slice(0, 300)); };
const meta = JSON.parse(fs.readFileSync("db/entities.json", "utf8")); const rls = JSON.parse(fs.readFileSync("db/rls.json", "utf8"));
const pg = new PGlite(); await pg.exec(fs.readFileSync("db/schema.sql", "utf8")); const db: any = { query: (s: string, p?: any[]) => pg.query(s, p) };
const t0 = Date.now(); const r = await importCsv(db, meta, "MarketCandle", CSV);
t(`imported ${r.read} real chunk rows (${((Date.now() - t0) / 1000).toFixed(0)}s)`, r.inserted === r.read && r.read > 1000, r);
const client: any = { asServiceRole: { entities: entities(db, meta, rls, { service: true }) } };

// the reference: the same rows served by the earlier stand-in layer, which already matched Base44's live output
const chunks: any[] = JSON.parse(fs.readFileSync(`${BASE}/extract/chunks.json`, "utf8"));
const fake: any = { asServiceRole: { entities: { MarketCandle: { async filter(q: any, o: any = {}) {
  let items = chunks.filter((c) => c.symbol === q.symbol && c.timeframe === q.timeframe); if (q.key?.$gte) items = items.filter((c) => c.key >= q.key.$gte);
  items.sort((a, b) => (a[o.sort || "key"] < b[o.sort || "key"] ? -1 : 1) * ((o.sort || "").startsWith("-") ? -1 : 1));
  const start = o.cursor ? Number(o.cursor) : 0, limit = o.limit || 50; return { items: items.slice(start, start + limit), next_cursor: start + limit < items.length ? String(start + limit) : undefined };
} } } } };
const realNow = Date.now; const ASOF = Date.parse("2026-12-03T00:49:06.790Z"); (Date as any).now = () => ASOF;
const TFS = ["D1", "H4", "H1", "M15", "M5"];
for (const sym of ["XAUUSD", "NAS100", "BTCUSD"]) {
  const a = await loadInstrumentFramesStored(client, sym, TFS), b = await loadInstrumentFramesStored(fake, sym, TFS);
  const sig = (fr: any[]) => fr.map((f) => `${f.tf}:${f.candles.length}:${f.candles[0]?.t}:${f.candles[f.candles.length - 1]?.t}:${f.candles[f.candles.length - 1]?.c}`).join("|");
  t(`${sym}: frames read from the new database equal the reference`, sig(a) === sig(b) && a.length > 0, [sig(a), sig(b)]);
  // Base44 holds 15 chunk keys twice (concurrent writes). Which twin wins is arbitrary there, so those candles may legitimately differ.
  const dupTs = new Set<string>(); const byKey = new Map<string, any[]>(); for (const c of chunks) { const k = c.key; byKey.set(k, [...(byKey.get(k) || []), c]); }
  for (const [, v] of byKey) if (v.length > 1) for (const c of v) for (const bar of JSON.parse(c.bars)) dupTs.add(`${c.symbol}:${c.timeframe}:${bar[0]}`);
  const unexpected: any[] = []; let twinDiffs = 0;
  for (let i = 0; i < a.length; i++) for (let j = 0; j < a[i].candles.length; j++) if (JSON.stringify(a[i].candles[j]) !== JSON.stringify(b[i].candles[j])) { if (dupTs.has(`${sym}:${a[i].tf}:${a[i].candles[j].t}`)) twinDiffs++; else unexpected.push({ tf: a[i].tf, j, got: a[i].candles[j], want: b[i].candles[j] }); }
  t(`${sym}: every candle identical (apart from ${twinDiffs} where Base44 itself holds two copies)`, unexpected.length === 0, unexpected.slice(0, 2));
}
(Date as any).now = realNow; console.log(bad ? `${bad} FAILED` : "all passed"); process.exit(bad ? 1 : 0);
