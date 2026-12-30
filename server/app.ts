import fs from "node:fs";
// The web layer. It answers the same addresses the Base44 library calls, so the app's screens and
// backend functions run unchanged once they point at this server.
import http from "node:http";
import { entities as makeEntities, type Db, type EntityMeta } from "./store.ts";
import { checkPassword, hashPassword, randomToken, signToken, verifyToken } from "./auth.ts";
import { createHash, randomInt } from "node:crypto";
import type { Config } from "./config.ts";
import type { Actor } from "./rls.ts";
import type { createIntegrations } from "./integrations.ts";
import { createWebServer } from "./web.ts";
import { isTesterEmail } from "../app/shared/access/testers.ts";
import type { createGoogle } from "./google.ts";

export type Deps = {
  cfg: Config; db: Db; meta: EntityMeta; rls: Record<string, any>;
  runFunction?: (name: string, req: { method: string; headers: Record<string, string>; body: Buffer }) => Promise<{ status: number; headers: Record<string, string>; body: Buffer }>;
  integrations?: ReturnType<typeof createIntegrations>;
  sendResetEmail?: (email: string, token: string) => Promise<void>;
  // Sends the 6-digit sign-up code. Throws when email is not available, and then sign-up simply skips the code step.
  sendOtpEmail?: (email: string, code: string) => Promise<void>;
  // Asks the member's old home (Base44) whether this email and password are right. Used only for members who have no password stored here yet.
  checkOldLogin?: (email: string, password: string) => Promise<boolean>;
  google?: ReturnType<typeof createGoogle>;   // "Continue with Google", when it has been set up
  webDir?: string;   // folder holding the built app screens; served from the same address as the data
  hooks?: { onChange?: (e: string, type: string, row: any, old?: any) => void; onAuth?: (event: "signup" | "login", user: { user_id: string; email: string }) => void };
};

// User records are not public: members read and edit themselves, admins everything.
const USER_RLS = {
  read: { $or: [{ id: "{{user.id}}" }, { user_condition: { role: "admin" } }] },
  create: { user_condition: { role: "admin" } },
  update: { $or: [{ id: "{{user.id}}" }, { user_condition: { role: "admin" } }] },
  delete: { user_condition: { role: "admin" } },
};

const MAX_BODY = 30 * 1024 * 1024;
const readBody = (req: http.IncomingMessage) => new Promise<Buffer>((res, rej) => { const c: Buffer[] = []; let n = 0; req.on("data", (d) => { n += d.length; if (n > MAX_BODY) { rej(Object.assign(new Error("request is too large"), { status: 413 })); req.destroy(); } else c.push(d); }); req.on("end", () => res(Buffer.concat(c))); req.on("error", rej); });
const toList = (v: any) => (typeof v === "string" && v ? v.split(",") : undefined);
const num = (v: any) => (v === undefined || v === "" ? undefined : Number(v));
const safeUser = (u: any) => (u ? { ...u } : u);


// ---- Maintenance wall: while the file /etc/thesystem/MAINTENANCE exists, everyone gets a "back soon" page.
// Turn on/off with tools/maintenance.sh. Telegram and Stripe webhooks, /health and the owner's bypass link still work.
const otps = new Map<string, { hash: string; exp: number; tries: number; sent: number }>();
const MAINT_FILE = process.env.MAINTENANCE_FILE || "/etc/thesystem/MAINTENANCE";
let maintCache: { at: number; key: string | null } = { at: 0, key: null };
function maintenanceKey(): string | null {
  const now = Date.now();
  if (now - maintCache.at < 1500) return maintCache.key;
  let key: string | null = null;
  try { key = (fs.readFileSync(MAINT_FILE, "utf8").split("\n")[0] || "").trim() || "none"; } catch { key = null; }
  maintCache = { at: now, key };
  return key;
}
const WALL = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>We'll be back soon</title><style>html,body{height:100%;margin:0}body{display:flex;align-items:center;justify-content:center;background:#0b0f14;color:#e8eef5;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;text-align:center;padding:24px;box-sizing:border-box}.c{max-width:420px}h1{font-size:28px;margin:0 0 12px}p{color:#9fb0c3;line-height:1.5;margin:0 0 8px}.d{width:12px;height:12px;border-radius:50%;background:#2dd4bf;margin:0 auto 22px;animation:p 1.6s ease-in-out infinite}@keyframes p{50%{opacity:.25}}</style></head><body><div class="c"><div class="d"></div><h1>We'll be back soon</h1><p>The System is offline for a short while.</p><p>Your trades and account are safe. Please check back shortly.</p></div></body></html>`;
function maintenanceWall(req: http.IncomingMessage, res: http.ServerResponse, url: URL): boolean {
  const key = maintenanceKey();
  if (!key) return false;
  const path = url.pathname;
  if (path === "/health") return false;
  if (/^\/api\/apps\/[^/]+\/functions\/(telegramWebhook|stripeWebhook)$/.test(path)) return false;
  const cookies = String(req.headers.cookie || "");
  if (key !== "none" && cookies.split(/;\s*/).includes(`tsbypass=${key}`)) return false;
  if (key !== "none" && url.searchParams.get("bypass") === key) {
    res.statusCode = 302; res.setHeader("Set-Cookie", `tsbypass=${key}; Path=/; Max-Age=43200; Secure; SameSite=Lax`);
    res.setHeader("Location", "/"); res.setHeader("Cache-Control", "no-store"); res.end(); return true;
  }
  res.setHeader("Retry-After", "600"); res.setHeader("Cache-Control", "no-store");
  if (path.startsWith("/api/")) {
    res.statusCode = 503; res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "maintenance", message: "We'll be back soon" })); return true;
  }
  res.statusCode = 503; res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(req.method === "HEAD" ? undefined : WALL); return true;
}


// ---- Paywall lock (server side). The app shows a paywall screen, but a screen alone can be skipped, so the
// server refuses every data and function call from a member whose trial is over and who has not paid.
// Same rule as app/shared/billing/state.ts: BILLING_ENFORCE=1 bills everyone, =test only BILLING_TEST_EMAILS;
// the owner and anyone with exempt=true are never locked; paid_until / grace / trial_ends_at decide the rest.
// A member with no billing record yet is refused too (never cached): the app's first call, accessState, starts their
// 14-day trial, so nobody can skip the paywall by never asking for it.
const OWNER_ID = "6a74f2003f7b0b8c2e11b5c6";
const LOCK_OPEN_FUNCTIONS = new Set(["accessState", "billing", "stripeWebhook", "telegramWebhook"]);
const LOCK_OPEN_ENTITIES = new Set(["User", "BillingAccount"]);
const lockCache = new Map<string, { at: number; locked: boolean }>();
async function paywallLocked(db: Db, actor: any): Promise<boolean> {
  const mode = String(process.env.BILLING_ENFORCE || "");
  if (!actor?.id || actor.service || actor.id === OWNER_ID || isTesterEmail(actor.email)) return false;
  if (mode === "test") {
    const tests = String(process.env.BILLING_TEST_EMAILS || "").toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
    if (!tests.includes(String(actor.email || "").toLowerCase())) return false;
  } else if (mode !== "1") return false;
  const hit = lockCache.get(actor.id);
  if (hit && Date.now() - hit.at < 30_000) return hit.locked;
  const { rows } = await db.query(`SELECT data FROM e_billing_account WHERE data->>'user_id'=$1 LIMIT 1`, [actor.id]);
  const b = rows[0]?.data;
  if (!b) return true;
  let locked = false;
  if (b.exempt !== true) {
    const now = Date.now();
    const t = (v: any) => Date.parse(String(v || ""));
    const live = (v: any) => Number.isFinite(t(v)) && t(v) > now;
    locked = !(live(b.paid_until) || live(b.grace_until) || live(b.trial_ends_at));
  }
  lockCache.set(actor.id, { at: Date.now(), locked });
  return locked;
}

export function createApp(d: Deps) {
  const rls = { ...d.rls, User: USER_RLS };
  const noMemory = (db: Db) => db;
  const web = d.webDir ? createWebServer(d.webDir) : null;

  async function actorFrom(req: http.IncomingMessage): Promise<Actor> {
    const h = String(req.headers.authorization || "");
    if (!h.startsWith("Bearer ")) return null;
    const p = verifyToken(h.slice(7), d.cfg.jwtSecret);
    if (!p) return null;
    if (p.service) return { service: true };
    const { rows } = await d.db.query(`SELECT id, data FROM e_user WHERE id=$1`, [p.sub]);
    if (!rows[0]) return null;
    return { id: rows[0].id, role: rows[0].data?.role || "user", email: rows[0].data?.email } as any;
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url || "/", "http://x");
    const origin = String(req.headers.origin || "");
    if (origin && (d.cfg.allowedOrigins.includes(origin) || d.cfg.allowedOrigins.includes("*"))) {
      res.setHeader("Access-Control-Allow-Origin", origin); res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, X-App-Id, X-Origin-URL, X-Base44-Anonymous-Id, on-behalf-of, Base44-Functions-Version, X-Data-Env");
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
    }
    if (req.method === "OPTIONS") { res.statusCode = 204; return res.end(); }
    if (maintenanceWall(req, res, url)) return;
    const send = (status: number, body: any) => { res.statusCode = status; res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(body)); };
    try {
      if (url.pathname === "/health") { await d.db.query("select 1"); return send(200, { ok: true, safeMode: !d.cfg.liveMode }); }
      if (url.pathname.startsWith("/files/") && d.integrations) {
        const f = d.integrations.serve(url.pathname, url.searchParams);
        if (f.status !== 200) return send(f.status, { error: "not available" });
        res.setHeader("Content-Type", f.type!); res.setHeader("X-Content-Type-Options", "nosniff"); res.setHeader("Accept-Ranges", "bytes");
        // Public files have names that never change content, so browsers may keep them; private ones are short-lived.
        res.setHeader("Cache-Control", f.kind === "public" ? "public, max-age=2592000" : "private, max-age=300");
        // Phones will not play or seek a video unless the server answers byte-range requests.
        const rg = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ""));
        if (rg && f.size! > 0 && (rg[1] || rg[2])) {
          let start = rg[1] ? Number(rg[1]) : Math.max(0, f.size! - Number(rg[2])); let end = rg[1] && rg[2] ? Number(rg[2]) : f.size! - 1;
          end = Math.min(end, f.size! - 1);
          if (start > end || start >= f.size!) { f.stream!.destroy(); res.statusCode = 416; res.setHeader("Content-Range", `bytes */${f.size}`); return res.end(); }
          f.stream!.destroy();
          res.statusCode = 206; res.setHeader("Content-Range", `bytes ${start}-${end}/${f.size}`); res.setHeader("Content-Length", String(end - start + 1));
          return fs.createReadStream(f.file!, { start, end }).pipe(res) && undefined;
        }
        res.statusCode = 200; res.setHeader("Content-Length", String(f.size));
        return f.stream!.pipe(res) && undefined;
      }
      if (url.pathname.startsWith("/api/app-logs/")) { await readBody(req); return send(200, {}); } // page-visit pings: nothing is kept
      // ---- Log out: the app's library sends the browser here, then back to the page it came from ----
      if (req.method === "GET" && url.pathname === "/api/apps/auth/logout") {
        const base = (d.cfg.publicUrl || `http://${req.headers.host || "localhost"}`).replace(/\/$/, "");
        let to = `${base}/`;
        try { const u = new URL(url.searchParams.get("from_url") || "/", base); if (u.origin === new URL(base).origin || d.cfg.allowedOrigins.includes(u.origin)) to = u.toString(); } catch { /* keep the home page */ }
        res.statusCode = 302; res.setHeader("Location", to); res.setHeader("Cache-Control", "no-store"); return res.end();
      }
      // ---- Continue with Google (the app's own library sends the browser to /api/apps/auth/login) ----
      if (d.google && req.method === "GET" && (url.pathname === "/api/apps/auth/login" || url.pathname === "/api/apps/auth/google/callback")) {
        const go = (to: string, cookies: string[] = []) => { res.statusCode = 302; res.setHeader("Location", to); res.setHeader("Cache-Control", "no-store"); if (cookies.length) res.setHeader("Set-Cookie", cookies); res.end(); };
        if (url.pathname === "/api/apps/auth/login") { const r: any = d.google.start(url.searchParams.get("from_url")); return go(r.redirect, r.cookie ? [r.cookie] : []); }
        const r: any = await d.google.callback(url.searchParams, req.headers.cookie);
        if (r.failed) return go(r.redirect, [r.clear]);
        const svcG = makeEntities(d.db, d.meta, rls, { service: true }, d.hooks);
        const known = await d.db.query(`SELECT id FROM e_user WHERE lower(data->>'email')=$1 LIMIT 1`, [r.email]);
        let uid = known.rows[0]?.id as string | undefined;
        if (!uid && d.cfg.allowRegister) uid = (await svcG.User.create({ email: r.email, full_name: r.name || r.email.split("@")[0], role: "user" })).id;
        if (!uid) return go(`${new URL(r.from).origin}/login?google_error=not_a_member`, [r.clear]);
        d.hooks?.onAuth?.("login", { user_id: uid, email: r.email });
        const back = new URL(r.from); back.searchParams.set("access_token", signToken({ sub: uid }, d.cfg.jwtSecret, 60 * 60 * 24 * 30));
        return go(back.toString(), [r.clear]);
      }
      const m = url.pathname.match(/^\/api\/apps\/([^/]+)\/(.*)$/);
      if (!m) {
        if (!url.pathname.startsWith("/api/") && web?.serve(req, res)) return;     // the app's screens
        return send(404, { error: "not found" });
      }
      const rest = m[2].split("/").filter(Boolean).map(decodeURIComponent);
      const actor = await actorFrom(req);
      const raw = ["GET", "HEAD"].includes(req.method || "") ? Buffer.alloc(0) : await readBody(req);
      const json = () => { try { return raw.length ? JSON.parse(raw.toString("utf8")) : {}; } catch { throw Object.assign(new Error("invalid JSON"), { status: 400 }); } };
      const q = Object.fromEntries(url.searchParams);

      // ---- paywall lock: a locked member can only reach the paywall's own calls ----
      if (actor?.id && (rest[0] === "entities" || rest[0] === "functions" || rest[0] === "integration-endpoints")) {
        const open = (rest[0] === "functions" && LOCK_OPEN_FUNCTIONS.has(String(rest[1]))) || (rest[0] === "entities" && LOCK_OPEN_ENTITIES.has(String(rest[1])));
        if (!open && await paywallLocked(d.db, actor)) return send(402, { error: "Your free trial has ended. Subscribe to keep using The System.", message: "Your free trial has ended. Subscribe to keep using The System.", code: "subscription_required" });
      }

      // ---- what the screens ask before anyone has signed in ----
      if (m[1] === "public") {
        if (rest[1] === "public-settings") return send(200, { id: rest[3] || d.cfg.appId, public_settings: {} });
        if (rest[0] === "login-info") return send(200, { name: "The System", auth_config: { mfa_policy: "none", enable_username_password: true, enable_google_login: !!d.google } });
        return send(404, { error: "not found" });
      }
      if (rest[0] === "analytics") return send(200, {});                            // usage pings: nothing is kept

      // ---- entities ----
      if (rest[0] === "entities" && rest[1]) {
        const name = rest[1];
        if (!d.meta[name]) return send(404, { error: `unknown entity ${name}` });
        const ent = makeEntities(d.db, d.meta, rls, actor, d.hooks)[name];
        const tail = rest.slice(2); const method = req.method;
        const query = () => (q.q ? JSON.parse(q.q) : {});
        if (name === "User" && tail[0] === "me") {
          if (!actor?.id) return send(401, { error: "not signed in" });
          if (method === "PUT") { const b = json(); delete b.role; delete b.email; return send(200, safeUser(await ent.update(actor.id, b))); }
          return send(200, safeUser(await ent.get(actor.id)));
        }
        if (!tail.length) {
          if (method === "GET") return send(200, await ent.filter(query(), { sort: q.sort, limit: num(q.limit), skip: num(q.skip), fields: toList(q.fields) }));
          if (method === "POST") return send(200, await ent.create(json()));
          if (method === "DELETE") return send(200, await ent.deleteMany(json()));
        }
        if (tail[0] === "v2" && tail[1] === "list") return send(200, await ent.filter(query(), { sort: q.sort, limit: num(q.limit), cursor: q.cursor, fields: toList(q.fields) }));
        if (tail[0] === "count") return send(200, { count: await ent.count(query()) });
        if (tail[0] === "bulk") { if (method === "POST") return send(200, await ent.bulkCreate(json())); if (method === "PUT") return send(200, await ent.bulkUpdate(json())); }
        if (tail[0] === "update-many" && method === "PATCH") { const b = json(); return send(200, await ent.updateMany(b.query, b.data)); }
        if (tail[0] === "upsert" && method === "POST") { const b = json(); return send(200, await ent.upsertRecords(Array.isArray(b.records) ? b.records : [b.records], b.key)); }
        if (tail[0] === "aggregate" && method === "POST") return send(200, await ent.aggregate(json()));
        if (tail.length === 1) {
          if (method === "GET") { const row = await ent.get(tail[0]); return row ? send(200, row) : send(404, { error: "not found" }); }
          if (method === "PUT") return send(200, await ent.update(tail[0], json()));
          if (method === "DELETE") return send(200, await ent.delete(tail[0]));
        }
        return send(404, { error: "not found" });
      }

      // ---- sign-in ----
      if (rest[0] === "auth") {
        const issueOtp = async (email: string) => {
          if (!d.sendOtpEmail) throw new Error("email is not set up");
          const code = String(randomInt(0, 1000000)).padStart(6, "0");
          await d.sendOtpEmail(email, code);               // only remembered once the email really went out
          otps.set(email, { hash: createHash("sha256").update(code).digest("hex"), exp: Date.now() + 15 * 60000, tries: 0, sent: Date.now() });
        };
        const b = req.method === "POST" ? json() : {};
        const svc = makeEntities(d.db, d.meta, rls, { service: true }, d.hooks);
        if (rest[1] === "login") {
          const email = String(b.email || "").trim().toLowerCase();
          const { rows } = await d.db.query(`SELECT * FROM auth_credentials WHERE lower(email)=$1`, [email]);
          let cred = rows[0];
          // A member who came over from Base44 and has not set a password here yet: let them in with the password they already have,
          // checked once against the old system, then keep it here (scrambled) so the old system is never asked again for them.
          if (d.checkOldLogin && b.password && (!cred || !cred.password_hash)) {
            const known = await d.db.query(`SELECT id FROM e_user WHERE lower(data->>'email')=$1 LIMIT 1`, [email]);
            if (known.rows[0] && await d.checkOldLogin(email, String(b.password))) {
              const hash = hashPassword(String(b.password));
              if (cred) await d.db.query(`UPDATE auth_credentials SET password_hash=$2, updated_date=now() WHERE user_id=$1 AND password_hash IS NULL`, [cred.user_id, hash]);
              else await d.db.query(`INSERT INTO auth_credentials(user_id,email,password_hash) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [known.rows[0].id, email, hash]);
              cred = { user_id: known.rows[0].id, password_hash: hash };
            }
          }
          if (!cred || !checkPassword(String(b.password || ""), cred.password_hash)) return send(401, { error: "Invalid email or password", message: "Invalid email or password" });
          const user = await svc.User.get(cred.user_id);
          d.hooks?.onAuth?.("login", { user_id: user.id, email });
          return send(200, { access_token: signToken({ sub: user.id }, d.cfg.jwtSecret, 60 * 60 * 24 * 30), user });
        }
        if (rest[1] === "register") {
          if (!d.cfg.allowRegister) return send(403, { error: "Sign-up is closed on this server for now", message: "Sign-up is closed on this server for now" });
          const email = String(b.email || "").trim().toLowerCase(); const pw = String(b.password || "");
          if (!email.includes("@") || pw.length < 8) return send(400, { error: "A valid email and a password of at least 8 characters are needed" });
          const exists = await d.db.query(`SELECT 1 FROM auth_credentials WHERE lower(email)=$1`, [email]);
          if (exists.rows[0]) { console.log(`[auth] register 409 ${email.replace(/^(.{2}).*(@.*)$/, "$1***$2")}`); return send(409, { error: "An account with that email already exists" }); }
          // A member who came over from Base44 already has a record here (with their data) but no sign-in yet. Making a second,
          // empty record for them is what split accounts in two. They sign in with their old password or use Forgot password.
          const known = await d.db.query(`SELECT 1 FROM e_user WHERE lower(trim(data->>'email'))=$1 LIMIT 1`, [email]);
          if (known.rows[0]) { const msg = "You already have an account with this email. Use Sign in with your old password, or tap Forgot password to set a new one."; console.log(`[auth] register blocked, member exists ${email.replace(/^(.{2}).*(@.*)$/, "$1***$2")}`); return send(409, { error: msg, message: msg }); }
          const user = await svc.User.create({ email, full_name: b.full_name || b.name || email.split("@")[0], role: "user" });
          await d.db.query(`INSERT INTO auth_credentials(user_id,email,password_hash) VALUES ($1,$2,$3)`, [user.id, email, hashPassword(pw)]);
          d.hooks?.onAuth?.("signup", { user_id: user.id, email });
          // Send the 6-digit code. If email cannot be sent right now, do not strand the new member on a code screen that
          // will never get a code: tell the app they are verified and let them straight in.
          let verified = false;
          try { await issueOtp(email); } catch (e: any) { verified = true; console.error("signup code not sent, letting the member in:", e?.message || e); }
          return send(200, { access_token: signToken({ sub: user.id }, d.cfg.jwtSecret, 60 * 60 * 24 * 30), user, verified });
        }
        if (rest[1] === "resend-otp") {
          const email = String(b.email || "").trim().toLowerCase();
          const { rows } = await d.db.query(`SELECT 1 FROM auth_credentials WHERE lower(email)=$1`, [email]);
          if (!rows[0]) return send(200, { success: true }); // same answer either way
          const last = otps.get(email);
          if (last && Date.now() - last.sent < 30000) return send(429, { error: "Please wait a few seconds before asking for another code", message: "Please wait a few seconds before asking for another code" });
          try { await issueOtp(email); } catch { return send(503, { error: "We could not send the email right now. Please try again in a few minutes.", message: "We could not send the email right now. Please try again in a few minutes." }); }
          return send(200, { success: true });
        }
        if (rest[1] === "verify-otp") {
          const email = String(b.email || "").trim().toLowerCase(); const code = String(b.otp_code || "").trim();
          const o = otps.get(email);
          if (!o || o.exp < Date.now()) return send(400, { error: "That code has expired. Ask for a new one.", message: "That code has expired. Ask for a new one." });
          if (o.tries >= 5) { otps.delete(email); return send(429, { error: "Too many wrong tries. Ask for a new code.", message: "Too many wrong tries. Ask for a new code." }); }
          if (createHash("sha256").update(code).digest("hex") !== o.hash) { o.tries += 1; return send(400, { error: "That code is not right", message: "That code is not right" }); }
          otps.delete(email);
          const { rows } = await d.db.query(`SELECT user_id FROM auth_credentials WHERE lower(email)=$1`, [email]);
          if (!rows[0]) return send(400, { error: "No account for that email" });
          const user = await svc.User.get(rows[0].user_id);
          return send(200, { access_token: signToken({ sub: user.id }, d.cfg.jwtSecret, 60 * 60 * 24 * 30), user });
        }
        if (rest[1] === "reset-password-request") {
          const email = String(b.email || "").trim().toLowerCase(); const tok = randomToken();
          // Members who came over from Base44 have no password here yet: give them an empty sign-in record so the reset has something to set.
          const known = await d.db.query(`SELECT id FROM e_user WHERE lower(data->>'email')=$1 LIMIT 1`, [email]);
          if (known.rows[0]) await d.db.query(`INSERT INTO auth_credentials(user_id,email) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [known.rows[0].id, email]);
          const r = await d.db.query(`UPDATE auth_credentials SET reset_token_hash=$2, reset_expires=now()+interval '1 hour' WHERE lower(email)=$1 RETURNING 1`, [email, createHash("sha256").update(tok).digest("hex")]);
          if (r.rows[0] && d.sendResetEmail) await d.sendResetEmail(email, tok); // same answer either way, so nobody can probe which emails exist
          return send(200, { success: true });
        }
        if (rest[1] === "reset-password") {
          if (String(b.new_password || "").length < 8) return send(400, { error: "New password must be at least 8 characters" });
          const r = await d.db.query(`UPDATE auth_credentials SET password_hash=$2, reset_token_hash=NULL, reset_expires=NULL, updated_date=now() WHERE reset_token_hash=$1 AND reset_expires>now() RETURNING user_id`,
            [createHash("sha256").update(String(b.reset_token || "")).digest("hex"), hashPassword(String(b.new_password || ""))]);
          return r.rows[0] ? send(200, { success: true }) : send(400, { error: "That reset link is not valid or has expired" });
        }
        if (rest[1] === "change-password") {
          if (!actor?.id) return send(401, { error: "not signed in" });
          const { rows } = await d.db.query(`SELECT password_hash FROM auth_credentials WHERE user_id=$1`, [actor.id]);
          if (!checkPassword(String(b.current_password || ""), rows[0]?.password_hash)) return send(400, { error: "Current password is wrong" });
          if (String(b.new_password || "").length < 8) return send(400, { error: "New password must be at least 8 characters" });
          await d.db.query(`UPDATE auth_credentials SET password_hash=$2, updated_date=now() WHERE user_id=$1`, [actor.id, hashPassword(String(b.new_password))]);
          return send(200, { success: true });
        }
        return send(404, { error: "not found" });
      }

      // ---- built-in services ----
      if (rest[0] === "integration-endpoints" && rest[1] === "Core" && rest[2]) {
        if (!d.integrations) return send(501, { error: "integrations not connected" });
        return send(200, await d.integrations.handle(rest[2], actor, { body: raw, contentType: String(req.headers["content-type"] || "application/json") }));
      }

      // ---- backend functions ----
      if (rest[0] === "functions" && rest[1]) {
        if (!d.runFunction) return send(501, { error: "function runner not connected yet" });
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers[k] = v;
        const out = await d.runFunction(rest[1], { method: req.method || "POST", headers, body: raw });
        res.statusCode = out.status; for (const [k, v] of Object.entries(out.headers)) res.setHeader(k, v);
        return res.end(out.body);
      }
      return send(404, { error: "not found" });
    } catch (e: any) {
      const status = e?.status || (/invalid input|unsupported|bad field/.test(String(e?.message)) ? 400 : 500);
      if (status >= 500) console.error("[server]", req.method, req.url, e?.stack || e);
      return send(status, { error: e?.message || "error", message: e?.message || "error" });
    }
  }
  return { handler: (req: http.IncomingMessage, res: http.ServerResponse) => { handle(req, res); }, signServiceToken: () => signToken({ service: true }, d.cfg.jwtSecret, 60 * 10) };
}
