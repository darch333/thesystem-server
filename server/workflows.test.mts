import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";
import http from "node:http";
import { createClient } from "@base44/sdk";
import { createApp } from "./app.ts";
import { createWorkflowEngine, evalExpr, resolve } from "./workflows.ts";

let bad = 0; const t = (n: string, ok: boolean, x?: any) => { if (!ok) bad++; console.log(ok ? "ok  " : "FAIL", n, ok ? "" : JSON.stringify(x)?.slice(0, 300)); };
t("jq expression", evalExpr("${ .trigger.data.armed == true and (.trigger.old_data.armed // false) == false }", { trigger: { data: { armed: true }, old_data: { armed: false } } }) === true);
t("args resolve", JSON.stringify(resolve({ a: "${ .trigger.user_id }", b: 2 }, { trigger: { user_id: "u9" } })) === '{"a":"u9","b":2}');

const calls: any[] = []; let tickReply: any = { hold: false, more: true };
const run = async (name: string, req: any) => { const args = JSON.parse(req.body.toString() || "{}"); calls.push([name, args]); const body = name === "autoReconnect" && args.action === "tick" ? tickReply : { ok: true }; return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(body)) }; };
const eng = createWorkflowEngine({ dir: "app/workflows", run, enabled: "all", waitScale: 0, log: () => {} });
t("all 32 workflows load", eng.workflows.length === 32, eng.workflows.length);

// branching workflow: tick -> more -> wait -> rearm
await eng.runWorkflow(eng.workflows.find((w) => w.name === "MT5 Reconnect Run")!, { data: { armed: true } });
t("tick then rearm when more accounts remain", JSON.stringify(calls.map((c) => [c[0], c[1].action])) === '[["autoReconnect","tick"],["autoReconnect","rearm"]]', calls);
calls.length = 0; tickReply = { hold: false, more: false };
await eng.runWorkflow(eng.workflows.find((w) => w.name === "MT5 Reconnect Run")!, {});
t("tick only when queue is finished", calls.length === 1, calls);
calls.length = 0;
await eng.runWorkflow(eng.workflows.find((w) => w.name === "Chart Tail Refresh")!, {});
t("multi-step workflow runs its steps in order (stops after the scope refresh; candle trimming stays off)", calls.map((c) => c[0]).join() === "barsBackfill,barsBackfill", calls);

// triggers wired to real data changes
calls.length = 0; tickReply = { hold: false, more: false };
const meta = JSON.parse(fs.readFileSync("db/entities.json", "utf8")); const rls = JSON.parse(fs.readFileSync("db/rls.json", "utf8"));
const pg = new PGlite(); await pg.exec(fs.readFileSync("db/schema.sql", "utf8")); await pg.exec(fs.readFileSync("db/auth.sql", "utf8"));
const eng2 = createWorkflowEngine({ dir: "app/workflows", run, enabled: ["MT5 Reconnect Run", "Signal Telegram Fanout", "Admin Invite Auto-Grant", "Auto Execution On Signal"], waitScale: 0, log: () => {} });
const cfg: any = { port: 0, appId: "thesystem", jwtSecret: "s", databaseUrl: "", liveMode: false, allowRegister: true, allowedOrigins: [], publicUrl: "" };
const app: any = createApp({ cfg, db: { query: (s, p) => pg.query(s, p) as any }, meta, rls, hooks: { onChange: eng2.onEntity, onAuth: eng2.onAuth } });
const srv = http.createServer(app.handler); await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
const url = `http://127.0.0.1:${(srv.address() as any).port}`;
const svc = createClient({ serverUrl: url, appId: "thesystem", serviceToken: app.signServiceToken() }).asServiceRole;
const wait = (ms = 400) => new Promise((r) => setTimeout(r, ms));
const rr: any = await svc.entities.ReconnectRun.create({ armed: false }); await wait();
t("condition false -> not triggered", calls.length === 0, calls);
await svc.entities.ReconnectRun.update(rr.id, { armed: true }); await wait(600);
t("update armed false->true triggers via old_data", calls.some((c) => c[0] === "autoReconnect"), calls);
calls.length = 0; await svc.entities.ReconnectRun.update(rr.id, { armed: true }); await wait();
t("armed stays true -> not triggered again", calls.length === 0, calls);
await svc.entities.Signal.create({ symbol: "XAUUSD" }); await wait();
t("Signal create fires telegram fan-out and auto-exec", calls.map((c) => c[0]).sort().join() === "autoExecRun,telegramNotify", calls);
calls.length = 0; await createClient({ serverUrl: url, appId: "thesystem" }).auth.register({ email: "n@x.com", password: "longpassword1" }); await wait();
t("sign-up triggers admin-invite check with user id", calls[0]?.[0] === "consumeAdminInvite" && calls[0][1].email === "n@x.com", calls);
const eng3 = createWorkflowEngine({ dir: "app/workflows", run, enabled: [], waitScale: 0, log: () => {} });
calls.length = 0; eng3.onEntity("Signal", "create", { id: "x" }); await wait(200);
t("nothing switched on -> nothing runs", calls.length === 0);
srv.close(); console.log(bad ? `${bad} FAILED` : "all passed"); process.exit(bad ? 1 : 0);
