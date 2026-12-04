// End to end: the real Base44 library talks to this server, exactly as the app and its functions will.
import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";
import http from "node:http";
import { createClient } from "@base44/sdk";
import { createApp } from "./app.ts";
import { startRunner } from "./runner.ts";
import path from "node:path";

const meta = JSON.parse(fs.readFileSync("db/entities.json", "utf8"));
const rls = JSON.parse(fs.readFileSync("db/rls.json", "utf8"));
const pg = new PGlite();
await pg.exec(fs.readFileSync("db/schema.sql", "utf8")); await pg.exec(fs.readFileSync("db/auth.sql", "utf8"));
const cfg = { port: 0, appId: "thesystem", jwtSecret: "test-secret", databaseUrl: "", liveMode: false, allowRegister: true, allowedOrigins: [], publicUrl: "" };
let runner: any = null;
const app: any = createApp({ cfg, db: { query: (s, p) => pg.query(s, p) as any }, meta, rls, runFunction: (n, r) => runner.run(n, r) });
const srv = http.createServer(app.handler); await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
const serverUrl = `http://127.0.0.1:${(srv.address() as any).port}`;
const DENO = process.env.DENO_BIN || "deno";
runner = startRunner({ functionsDir: path.resolve("test/functions"), denoBin: DENO, hostScript: path.resolve("server/functionHost.ts"), importMap: path.resolve("app/import_map.json"), apiUrl: serverUrl, hostPort: 18081, signServiceToken: app.signServiceToken, env: { ...process.env, APP_ID: "thesystem", TEST_SECRET: "s3cret" } });
await new Promise((r) => setTimeout(r, 3000));
let bad = 0; const t = (n: string, ok: boolean, x?: any) => { if (!ok) bad++; console.log(ok ? "ok  " : "FAIL", n, ok ? "" : JSON.stringify(x)?.slice(0, 300)); };

const anon = createClient({ serverUrl, appId: "thesystem" });
const svc = createClient({ serverUrl, appId: "thesystem", serviceToken: app.signServiceToken() }).asServiceRole;

// sign-up, sign-in, me
const reg: any = await anon.auth.register({ email: "a@x.com", password: "longpassword1", full_name: "Anna" });
t("register returns a token and user", !!reg.access_token && reg.user.email === "a@x.com", reg);
const login: any = await anon.auth.loginViaEmailPassword("a@x.com", "longpassword1");
t("login works", !!login.access_token, login);
let wrong = false; try { await anon.auth.loginViaEmailPassword("a@x.com", "nope-nope-nope"); } catch { wrong = true; }
t("wrong password refused", wrong);
const anna = createClient({ serverUrl, appId: "thesystem", token: login.access_token });
const me: any = await anna.auth.me(); t("auth.me returns the member", me.email === "a@x.com" && me.role === "user", me);
await anon.auth.register({ email: "b@x.com", password: "longpassword2", full_name: "Bob" });
const bob = createClient({ serverUrl, appId: "thesystem", token: (await anon.auth.loginViaEmailPassword("b@x.com", "longpassword2") as any).access_token });
t("a member cannot list other users", (await anna.entities.User.list()).length === 1);

// data through the real library
await svc.entities.MarketCandle.bulkCreate([1, 2, 3].map((n) => ({ key: `XAUUSD:M5#00000000000000${n}`, symbol: "XAUUSD", timeframe: "M5", bars: "[]", last_bar_ms: n })));
const arr: any = await svc.entities.MarketCandle.filter({ symbol: "XAUUSD", key: { $gte: "XAUUSD:M5#000000000000002" } }, "key", 10);
t("filter(query, sort, limit) array", Array.isArray(arr) && arr.length === 2, arr);
const page: any = await svc.entities.MarketCandle.filter({ symbol: "XAUUSD" }, { sort: "-key", limit: 2 });
t("filter(query, options) page + next_cursor", page.items?.length === 2 && !!page.next_cursor, page);
const page2: any = await svc.entities.MarketCandle.filter({ symbol: "XAUUSD" }, { sort: "-key", limit: 2, cursor: page.next_cursor });
t("second page", page2.items.length === 1 && !page2.next_cursor, page2);
t("count", (await svc.entities.MarketCandle.count({ symbol: "XAUUSD" })) === 3);
const up1: any = await svc.entities.RuntimeCache.upsert([{ key: "k1", payload: "a" }], { key: "key" });
const up2: any = await svc.entities.RuntimeCache.upsert([{ key: "k1", payload: "b" }], { key: "key" });
t("upsert creates then updates", up1.created === 1 && up2.updated === 1 && (await svc.entities.RuntimeCache.filter({ key: "k1" })).length === 1, [up1, up2]);
await svc.entities.QuoteSourceStat.create({ key: "c", rest_calls_total: 5 });
await svc.entities.QuoteSourceStat.updateMany({ key: "c" }, { $inc: { rest_calls_total: 1 } });
t("updateMany $inc is applied", (await svc.entities.QuoteSourceStat.filter({ key: "c" }))[0].rest_calls_total === 6);
const claim1: any = await svc.entities.AutoExecOrder.create({ status: "waiting", owner_user_id: "u1" });
const c1: any = await svc.entities.AutoExecOrder.updateMany({ id: claim1.id, status: "waiting" }, { $set: { status: "skipped" } });
const c2: any = await svc.entities.AutoExecOrder.updateMany({ id: claim1.id, status: "waiting" }, { $set: { status: "skipped2" } });
t("conditional claim only wins once", c1.updated === 1 && c2.updated === 0, [c1, c2]);
const del: any = await svc.entities.MarketCandle.deleteMany({ key: { $in: ["XAUUSD:M5#000000000000001"] } });
t("deleteMany", del.deleted === 1, del);
await svc.entities.TradeJournal.bulkCreate([{ outcome: "win", profit: 10 }, { outcome: "win", profit: 5 }, { outcome: "loss", profit: -4 }]);
const agg: any = await svc.entities.TradeJournal.aggregate({ groupBy: "outcome", sum: ["profit"] });
t("aggregate rows", agg.rows.find((r: any) => r.outcome === "win")?.sum_profit === 15 && agg.rows.find((r: any) => r.outcome === "loss")?.count === 1, agg);

// the rules, through the real library
let blocked = false; try { await anna.entities.AdminAuditLog.create({ x: 1 }); } catch { blocked = true; }
t("backend-only table blocks a member", blocked);
const annaNote: any = await anna.entities.NotificationSetting.create({ owner_user_id: me.id });
t("member can create their own settings row", annaNote.created_by_id === me.id, annaNote);
t("another member cannot see it", (await bob.entities.NotificationSetting.filter({})).length === 0);
t("owner sees it", (await anna.entities.NotificationSetting.filter({})).length === 1);
const blank = await fetch(`${serverUrl}/api/apps/thesystem/entities/AutoCopyAccount`);
t("signed-out caller gets nothing private", blank.status === 200 && (await blank.json()).length === 0);
const h: any = await (await fetch(`${serverUrl}/health`)).json();
t("health reports safe mode", h.ok === true && h.safeMode === true, h);
// backend functions: unchanged function code, run by Deno, talking back to this server
const fnAnon: any = await createClient({ serverUrl, appId: "thesystem" }).functions.invoke("hello", { n: 7 });
t("function runs for a signed-out caller", fnAnon.data?.who === null && fnAnon.data?.secret === "s3cret", fnAnon.data);
const fnAnna: any = await anna.functions.invoke("hello", { n: 8 });
t("function sees the signed-in member and their rules", fnAnna.data?.who === "a@x.com", fnAnna.data);
t("function wrote through service role", (await svc.entities.RuntimeCache.filter({ key: "fn:hello" }))[0]?.payload === "8");
runner.stop(); srv.close(); console.log(bad ? `${bad} FAILED` : "all passed"); process.exit(bad ? 1 : 0);
