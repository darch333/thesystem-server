// The server-side paywall lock: a locked member cannot reach data or functions, only the paywall's own calls.
import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";
import http from "node:http";
import { createApp } from "./app.ts";
import { signToken } from "./auth.ts";

let bad = 0; const t = (n: string, ok: boolean, x?: any) => { if (!ok) bad++; console.log(ok ? "ok  " : "FAIL", n, ok ? "" : JSON.stringify(x)?.slice(0, 300)); };
const APP = "6a74f2003f7b0b8c2e11b5c5"; const OWNER = "6a74f2003f7b0b8c2e11b5c6";
const meta = JSON.parse(fs.readFileSync("db/entities.json", "utf8")); const rls = JSON.parse(fs.readFileSync("db/rls.json", "utf8"));
const pg = new PGlite(); await pg.exec(fs.readFileSync("db/schema.sql", "utf8")); await pg.exec(fs.readFileSync("db/auth.sql", "utf8"));
const db: any = { query: (s: string, p?: any[]) => pg.query(s, p) };
const cfg: any = { port: 0, appId: APP, jwtSecret: "s", databaseUrl: "", liveMode: false, allowRegister: false, allowedOrigins: [], publicUrl: "" };
const ran: string[] = [];
const app: any = createApp({ cfg, db, meta, rls, runFunction: async (n) => { ran.push(n); return { status: 200, headers: { "content-type": "application/json" }, body: Buffer.from("{}") }; } });
const srv = http.createServer(app.handler); await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
const url = `http://127.0.0.1:${(srv.address() as any).port}/api/apps/${APP}`;
const day = 864e5; const iso = (ms: number) => new Date(Date.now() + ms).toISOString();
const mk = async (id: string, rec: any) => {
  await pg.query(`insert into e_user (id, data) values ($1, $2::jsonb)`, [id, JSON.stringify({ email: id + "@x.com", role: "user" })]);
  if (rec) await pg.query(`insert into e_billing_account (id, data) values ($1, $2::jsonb)`, ["b" + id, JSON.stringify({ user_id: id, ...rec })]);
  return { Authorization: "Bearer " + signToken({ sub: id }, "s", 600) };
};
const H = {
  expired: await mk("expired", { trial_ends_at: iso(-day), paid_until: null }),
  trial: await mk("trial", { trial_ends_at: iso(5 * day) }),
  paid: await mk("paid", { trial_ends_at: iso(-day), paid_until: iso(20 * day) }),
  exempt: await mk("exempt", { trial_ends_at: iso(-day), exempt: true }),
  fresh: await mk("fresh", null),
  [OWNER]: await mk(OWNER, { trial_ends_at: iso(-day) }),
};
const call = (who: any, p: string) => fetch(url + p, { method: p.startsWith("/functions") ? "POST" : "GET", headers: { ...who, "content-type": "application/json" }, body: p.startsWith("/functions") ? "{}" : undefined });

await pg.query(`insert into e_user (id, data) values ('bob', $1::jsonb)`, [JSON.stringify({ email: "Bobbygazal21@gmail.com", role: "user" })]);
await pg.query(`insert into e_billing_account (id, data) values ('bbob', $1::jsonb)`, [JSON.stringify({ user_id: "bob", trial_ends_at: iso(-day) })]);
const bob = { Authorization: "Bearer " + signToken({ sub: "bob" }, "s", 600) };
process.env.BILLING_ENFORCE = "";
t("switch off: nobody is locked", (await call(H.expired, "/functions/getFxRelayerAccount")).status === 200);
process.env.BILLING_ENFORCE = "1";
t("expired member: function refused 402", (await call(H.expired, "/functions/getFxRelayerAccount")).status === 402);
t("expired member: data refused 402", (await call(H.expired, "/entities/Signal")).status === 402);
t("expired member: paywall calls still open", (await call(H.expired, "/functions/accessState")).status === 200 && (await call(H.expired, "/functions/billing")).status === 200 && (await call(H.expired, "/entities/User/me")).status === 200);
t("trial member: allowed", (await call(H.trial, "/functions/getFxRelayerAccount")).status === 200);
t("paid member: allowed", (await call(H.paid, "/entities/Signal")).status === 200);
t("exempt member: allowed", (await call(H.exempt, "/functions/getFxRelayerAccount")).status === 200);
t("owner: never locked", (await call(H[OWNER], "/functions/getFxRelayerAccount")).status === 200);
t("no billing record yet: refused until accessState starts the trial", (await call(H.fresh, "/functions/getFxRelayerAccount")).status === 402);
await pg.query(`insert into e_billing_account (id, data) values ('bfresh', $1::jsonb)`, [JSON.stringify({ user_id: "fresh", trial_ends_at: iso(14 * day) })]);
t("...and allowed straight after (no stale refusal)", (await call(H.fresh, "/functions/getFxRelayerAccount")).status === 200);
t("signed-out call is not the lock's business", (await fetch(url + "/functions/getFxRelayerAccount", { method: "POST", body: "{}" })).status !== 402);
t("named tester is never locked, whatever the email case", (await call(bob, "/functions/getFxRelayerAccount")).status === 200);
process.env.BILLING_ENFORCE = "test"; process.env.BILLING_TEST_EMAILS = "somebody@else.com";
t("test mode: others not locked", (await call(H.expired, "/functions/getFxRelayerAccount")).status === 200);
srv.close(); console.log(bad ? `${bad} FAILED` : "all ok"); process.exit(bad ? 1 : 0);
