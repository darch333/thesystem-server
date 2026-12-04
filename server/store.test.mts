import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";
import { entities } from "./store.ts";
const meta = JSON.parse(fs.readFileSync("db/entities.json", "utf8"));
const rls = JSON.parse(fs.readFileSync("db/rls.json", "utf8"));
const pg = new PGlite(); await pg.exec(fs.readFileSync("db/schema.sql", "utf8"));
const db = { query: (s: string, p?: any[]) => pg.query(s, p) as any };
const svc = entities(db, meta, rls, { service: true });
const u1 = entities(db, meta, rls, { id: "u1", role: "user" });
const u2 = entities(db, meta, rls, { id: "u2", role: "user" });
const adm = entities(db, meta, rls, { id: "adm", role: "admin" });
let bad = 0; const t = (n: string, ok: boolean, x?: any) => { if (!ok) bad++; console.log(ok ? "ok  " : "FAIL", n, ok ? "" : JSON.stringify(x)); };

// chunk rows like the candle store
for (const [k, n] of [["XAUUSD:M5#000000000000001", 1], ["XAUUSD:M5#000000000000002", 2], ["XAUUSD:M5#000000000000003", 3], ["BTCUSD:M5#000000000000001", 9]])
  await svc.MarketCandle.create({ key: k, symbol: k.split(":")[0], timeframe: "M5", bars: "[]", last_bar_ms: n * 1000 });
let r = await svc.MarketCandle.filter({ symbol: "XAUUSD", timeframe: "M5", key: { $gte: "XAUUSD:M5#000000000000002" } }, { sort: "key", limit: 50 });
t("filter $gte string + sort key", Array.isArray(r) && r.length === 2 && r[0].key.endsWith("2"), r);
r = await svc.MarketCandle.filter({ symbol: "XAUUSD" }, { sort: "-key", limit: 2, cursor: undefined });
t("cursor paging returns page object", r.items.length === 2 && r.next_cursor === "2", r);
r = await svc.MarketCandle.filter({ symbol: "XAUUSD" }, { sort: "-key", limit: 2, cursor: r.next_cursor });
t("second page ends", r.items.length === 1 && !r.next_cursor, r);
r = await svc.MarketCandle.filter({ symbol: "XAUUSD", last_bar_ms: { $gte: 2000 } }, { fields: ["key"] });
t("numeric $gte + fields", r.length === 2 && Object.keys(r[0]).sort().join() === "id,key", r);
r = await svc.MarketCandle.filter({ symbol: { $in: ["XAUUSD", "BTCUSD"] } }, { limit: 10 });
t("$in", r.length === 4, r);
t("count", (await svc.MarketCandle.count({ symbol: "BTCUSD" })) === 1);
r = await svc.MarketCandle.filter({ deep_done: { $exists: false } }, { limit: 10 });
t("$exists false", r.length === 4, r);

// access rules through the real path
let blocked = false; try { await u1.AutoCopyAccount.create({ owner_user_id: "u1" }); } catch { blocked = true; }
t("member cannot create admin-only entity (matches Base44 rule)", blocked);
const ns = await u1.NotificationSetting.create({ owner_user_id: "u1" });
t("member creates own row (created_by_id rule)", ns.created_by_id === "u1", ns);
const a1 = await svc.AutoCopyAccount.create({ owner_user_id: "u1", name: "mine", created_by_id: "u1" });
await svc.AutoCopyAccount.create({ owner_user_id: "u2", name: "theirs", created_by_id: "u2" });
t("member sees only own", (await u1.AutoCopyAccount.filter({})).length === 1);
t("other member sees only theirs", (await u2.AutoCopyAccount.filter({})).length === 1);
t("admin sees both", (await adm.AutoCopyAccount.filter({})).length === 2);
let denied = false; try { await u2.AutoCopyAccount.update(a1.id, { name: "hack" }); } catch { denied = true; }
t("member cannot edit someone else's", denied);
t("owner can edit own", (await u1.AutoCopyAccount.update(a1.id, { name: "renamed" })).name === "renamed");
denied = false; try { await u1.AdminAuditLog.create({ x: 1 }); } catch { denied = true; }
t("backend-only entity blocks members", denied);
t("service role writes backend-only", !!(await svc.AdminAuditLog.create({ x: 1 })).id);
await svc.NotificationSetting.delete(ns.id);
const up = await svc.NotificationSetting.upsert({ owner_user_id: "u1" }, { on: true });
const up2 = await svc.NotificationSetting.upsert({ owner_user_id: "u1" }, { on: false });
t("upsert updates same row", up.id === up2.id && up2.on === false, [up, up2]);
t("get respects rules", (await u2.AutoCopyAccount.get(a1.id)) === null);
t("delete", (await u1.AutoCopyAccount.delete(a1.id)).success === true);
console.log(bad ? `${bad} FAILED` : "all passed");
