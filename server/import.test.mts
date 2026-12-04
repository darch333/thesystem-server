import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";
import { importCsv } from "../tools/import-csv.mts";
import { entities } from "./store.ts";

const canon = (v: any): any => Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v;
const sameShape = (a: any, b: any) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const IS = process.env.IS_CSV!, MC = process.env.MC_CSV!;
let bad = 0; const t = (n: string, ok: boolean, x?: any) => { if (!ok) bad++; console.log(ok ? "ok  " : "FAIL", n, ok ? "" : JSON.stringify(x)?.slice(0, 300)); };
const meta = JSON.parse(fs.readFileSync("db/entities.json", "utf8")); const rls = JSON.parse(fs.readFileSync("db/rls.json", "utf8"));
const pg = new PGlite(); await pg.exec(fs.readFileSync("db/schema.sql", "utf8")); const db: any = { query: (s: string, p?: any[]) => pg.query(s, p) };
const svc = entities(db, meta, rls, { service: true });

const r1 = await importCsv(db, meta, "InstrumentState", IS);
t("InstrumentState: all 29 rows loaded", r1.read === 29 && r1.inserted === 29 && r1.tableTotal === 29, r1);
const r1b = await importCsv(db, meta, "InstrumentState", IS);
t("running it twice adds nothing", r1b.inserted === 0 && r1b.tableTotal === 29, r1b);
const xau: any = (await svc.InstrumentState.filter({ symbol: "XAUUSD" }))[0];
import { parse as parseSync } from "csv-parse/sync";
const orig: any = (parseSync(fs.readFileSync(IS, "utf8"), { columns: true, bom: true, relax_quotes: true }) as any[]).find((r: any) => r.symbol === "XAUUSD");
t("numbers come back as numbers", typeof xau.score === "number" && xau.score === Number(orig.score) && typeof xau.atr === "number", [xau.score, orig.score]);
t("lists come back as lists", Array.isArray(xau.targets) && Array.isArray(xau.reasons) && sameShape(xau.targets, JSON.parse(orig.targets)), xau.targets?.slice?.(0, 1));
t("dates and ids kept", xau.id === orig.id && new Date(xau.created_date).getTime() === new Date(orig.created_date + "Z").getTime(), [xau.id, orig.id, xau.created_date, orig.created_date]);
t("booleans come back as booleans", typeof xau.delayed === "boolean", xau.delayed);

// a real slice of the candle store: bars must stay as the exact text, and chunk lookups must work
const lines = fs.readFileSync(MC, "utf8").split("\n"); const head = lines[0];
const slice = "/tmp/mc_slice.csv"; fs.writeFileSync(slice, [head, ...lines.slice(1, 3000).filter((l) => l.startsWith('"XAUUSD:') || l.startsWith('"AUDUSD:'))].join("\n") + "\n");
const r2 = await importCsv(db, meta, "MarketCandle", slice);
t("candle chunks loaded", r2.read > 100 && r2.inserted === r2.read, r2);
const one: any = (await svc.MarketCandle.filter({}, { limit: 1, sort: "key" }))[0];
t("bars kept as exact text that parses to the same bars", typeof one.bars === "string" && Array.isArray(JSON.parse(one.bars)) && JSON.parse(one.bars).length === one.bar_count, [typeof one.bars, one.bar_count]);
const rng: any[] = await svc.MarketCandle.filter({ symbol: "AUDUSD", timeframe: "M1", key: { $gte: "AUDUSD:M1#" } }, { sort: "key", limit: 5 });
t("the reader's key-range query works on imported chunks", rng.length > 0 && rng.every((c) => c.key.startsWith("AUDUSD:M1#")), rng.map((c) => c.key));
console.log(bad ? `${bad} FAILED` : "all passed"); process.exit(bad ? 1 : 0);
