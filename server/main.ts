import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { startRunner } from "./runner.ts";
import { createWorkflowEngine } from "./workflows.ts";
import { attachRealtime } from "./realtime.ts";
import { signToken } from "./auth.ts";
import { createGoogle } from "./google.ts";
import { createIntegrations } from "./integrations.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const cfg = loadConfig();
const pool = new pg.Pool({ connectionString: cfg.databaseUrl, max: 20 });
const meta = JSON.parse(fs.readFileSync(path.join(root, "db/entities.json"), "utf8"));
const rls = JSON.parse(fs.readFileSync(path.join(root, "db/rls.json"), "utf8"));

// An entity added after the first install gets its table here, once, the first time the server starts with it.
try {
  const have = new Set((await pool.query(`select table_name from information_schema.tables where table_schema='public'`)).rows.map((r: any) => r.table_name));
  for (const [name, m] of Object.entries<any>(meta)) {
    const t = String(m.table || "");
    if (!/^e_[a-z0-9_]+$/.test(t) || have.has(t)) continue;
    await pool.query(`CREATE TABLE IF NOT EXISTS ${t} (id text PRIMARY KEY, created_date timestamptz NOT NULL DEFAULT now(), updated_date timestamptz NOT NULL DEFAULT now(), created_by text, created_by_id text, is_sample boolean NOT NULL DEFAULT false, data jsonb NOT NULL DEFAULT '{}'::jsonb)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS ${t}_created_idx ON ${t} (created_date DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS ${t}_data_gin ON ${t} USING gin (data jsonb_path_ops)`);
    console.log(`[db] created table ${t} for ${name}`);
  }
} catch (e: any) { console.error("[db] could not check tables:", e?.message || e); }

// In safe mode no backend function runs unless it is named in SAFE_FUNCTIONS (comma list).
// This is on top of the fact that the broker, Telegram and email secrets are simply not on this server yet.
// "@db-only" stands for every function that can only touch this server's own database (list made by tools/fn-audit.mjs).
const safeList = new Set<string>();
for (const tok of (process.env.SAFE_FUNCTIONS || "").split(",").map((s) => s.trim()).filter(Boolean)) {
  if (tok === "@db-only") for (const n of JSON.parse(fs.readFileSync(path.join(root, "app/safe-functions.json"), "utf8")).dbOnly) safeList.add(n);
  else safeList.add(tok);
}
// Stage list: outward-facing functions switched on one stage at a time (app/stage-functions.json), applied on deploy.
try { for (const n of JSON.parse(fs.readFileSync(path.join(root, "app/stage-functions.json"), "utf8")).enabled || []) safeList.add(n); } catch {}
let runner: ReturnType<typeof startRunner> | null = null;
// One gate for every function call, whether it comes from a screen or from a timed job.
const gatedRun = async (name: string, req: any) => {
  if (!cfg.liveMode && !safeList.has(name))
    return { status: 503, headers: { "Content-Type": "application/json" }, body: Buffer.from(JSON.stringify({ error: `safe mode: function ${name} is not switched on`, safeMode: true })) };
  const t0 = Date.now();
  const out = await runner!.run(name, req);
  const ms = Date.now() - t0;
  // One log line for any call that is slow or failed - this is how a slow chart gets traced to the call behind it.
  if (ms >= 1000 || out.status >= 400) console.log(`[fn] ${name} ${out.status} ${ms}ms`);
  return out;
};
// Timed jobs: none run unless named in WORKFLOWS_ENABLED (comma list of workflow names, or "all").
const enabledRaw = (process.env.WORKFLOWS_ENABLED || "").trim();
// Timed jobs run as the app's owner (its oldest admin), the way they did on Base44 - several functions check that an admin is calling.
const ownerRun = async (name: string, req: any) => {
  try {
    const { rows } = await pool.query(`SELECT id FROM e_user WHERE data->>'role'='admin' ORDER BY created_date ASC LIMIT 1`);
    if (rows[0]) req = { ...req, headers: { ...req.headers, authorization: `Bearer ${signToken({ sub: rows[0].id }, cfg.jwtSecret, 600)}` } };
  } catch { /* runs as the service identity */ }
  return gatedRun(name, req);
};
const engine = createWorkflowEngine({ dir: path.join(root, "app/workflows"), run: ownerRun, enabled: enabledRaw === "all" ? "all" : enabledRaw.split(",").map((s) => s.trim()).filter(Boolean) });
let rt: ReturnType<typeof attachRealtime> | null = null;
const integrations = createIntegrations({ cfg, filesDir: process.env.FILES_DIR || "/var/lib/thesystem/files", env: process.env });
const appUrl = (process.env.APP_URL || cfg.publicUrl).replace(/\/$/, "");
const app: any = createApp({
  cfg, db: { query: (s, p) => pool.query(s, p) as any }, meta, rls,
  runFunction: gatedRun, integrations, webDir: process.env.WEB_DIR || path.join(root, "web/dist"),
  google: process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && appUrl ? createGoogle({ clientId: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET, appUrl, allowedOrigins: cfg.allowedOrigins, jwtSecret: cfg.jwtSecret }) : undefined,
  checkOldLogin: process.env.OLD_LOGIN === "true" ? (() => {
    // At most 8 tries per email per 10 minutes, so this cannot be used to hammer the old system or to guess passwords through it.
    const tries = new Map<string, number[]>();
    return async (email: string, password: string) => {
      const now = Date.now(); const recent = (tries.get(email) || []).filter((t) => now - t < 600000);
      if (recent.length >= 8) return false; recent.push(now); tries.set(email, recent);
      try {
        const r = await fetch(`https://base44.app/api/apps/${process.env.OLD_APP_ID || "6a74f2003f7b0b8c2e11b5c5"}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }), signal: AbortSignal.timeout(8000) });
        if (!r.ok) return false; const j: any = await r.json().catch(() => ({})); return !!j.access_token;
      } catch { return false; }
    };
  })() : undefined,
  sendResetEmail: async (email, token) => { if (cfg.liveMode || process.env.ALLOW_EMAIL === "true" || process.env.RESET_EMAIL === "true") await integrations.sendEmail(email, "Reset your password", `Use this link to choose a new password. It works for one hour.\n\n${appUrl}/reset-password?token=${token}\n\nIf you did not ask for this, ignore this email.`); },
  sendOtpEmail: async (email, code) => { if (!(cfg.liveMode || process.env.ALLOW_EMAIL === "true" || process.env.RESET_EMAIL === "true")) throw new Error("email is switched off"); await integrations.sendEmail(email, "Your The System verification code", `Your verification code is ${code}\n\nIt works for 15 minutes. If you did not sign up, ignore this email.`); },
  hooks: { onChange: (e: string, t: string, row: any, old?: any) => { engine.onEntity(e, t as any, row, old); rt?.publish(e, t, row); }, onAuth: engine.onAuth },
});
runner = startRunner({
  functionsDir: path.join(root, "app/functions"), denoBin: process.env.DENO_BIN || "/usr/local/bin/deno",
  hostScript: path.join(root, "server/functionHost.ts"), importMap: path.join(root, "app/import_map.json"),
  apiUrl: `http://127.0.0.1:${cfg.port}`, hostPort: Number(process.env.HOST_PORT || 8081), signServiceToken: app.signServiceToken, env: process.env,
});
const httpServer = http.createServer(app.handler);
rt = attachRealtime(httpServer, { appId: cfg.appId, jwtSecret: cfg.jwtSecret, db: { query: (s, p) => pool.query(s, p) as any }, rls, meta, allowedOrigins: cfg.allowedOrigins });
httpServer.listen(cfg.port, "127.0.0.1", () =>
  console.log(`[server] listening on 127.0.0.1:${cfg.port} · ${cfg.liveMode ? "LIVE" : "SAFE MODE (no function runs, nothing leaves this server)"}`));
engine.start();
process.on("SIGTERM", () => { engine.stop(); runner?.stop(); process.exit(0); });
