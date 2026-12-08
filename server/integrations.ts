// The built-in services the app calls through base44.integrations.Core: file storage, email, and the AI model.
// Files live on this server's disk. Email goes through Resend and the AI through Anthropic, both with keys held
// only in the server's private settings. All three are blocked in safe mode unless switched on by name.
import fs from "node:fs";
import path from "node:path";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Config } from "./config.ts";
import type { Actor } from "./rls.ts";

export type IntegrationEnv = { cfg: Config; filesDir: string; env: NodeJS.ProcessEnv; fetchImpl?: typeof fetch };
const MAX_BYTES = 25 * 1024 * 1024;
const fail = (status: number, message: string) => Object.assign(new Error(message), { status });

export function createIntegrations(o: IntegrationEnv) {
  const f = o.fetchImpl || fetch;
  const priv = path.join(o.filesDir, "private"), pub = path.join(o.filesDir, "public");
  fs.mkdirSync(priv, { recursive: true }); fs.mkdirSync(pub, { recursive: true });
  const allowed = (flag: string) => o.cfg.liveMode || o.env[flag] === "true";
  const sign = (uri: string, exp: number) => createHmac("sha256", o.cfg.jwtSecret).update(`${uri}.${exp}`).digest("base64url");
  const safeName = (n: string) => String(n || "").replace(/[^A-Za-z0-9._-]/g, "");
  const extOf = (name: string) => { const e = path.extname(name || "").toLowerCase().replace(/[^.a-z0-9]/g, ""); return e.length <= 8 ? e : ""; };
  const MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".pdf": "application/pdf", ".mp4": "video/mp4", ".webm": "video/webm", ".svg": "image/svg+xml", ".txt": "text/plain" };

  async function readFile(req: { body: Buffer; contentType: string }) {
    const r = new Request("http://x/", { method: "POST", headers: { "content-type": req.contentType }, body: req.body });
    const form = await r.formData(); const file: any = form.get("file");
    if (!file || typeof file === "string") throw fail(400, "no file was sent");
    if (file.size > MAX_BYTES) throw fail(413, "file is too large");
    return { bytes: Buffer.from(await file.arrayBuffer()), name: String(file.name || "") };
  }

  async function handle(name: string, actor: Actor, req: { body: Buffer; contentType: string }): Promise<any> {
    const json = () => { try { return JSON.parse(req.body.toString("utf8") || "{}"); } catch { throw fail(400, "invalid JSON"); } };
    if (name === "UploadPrivateFile" || name === "UploadPublicFile") {
      if (!actor) throw fail(401, "sign in to upload files");
      const { bytes, name: fname } = await readFile(req);
      const id = randomBytes(16).toString("hex") + extOf(fname);
      if (name === "UploadPrivateFile") { fs.writeFileSync(path.join(priv, id), bytes); return { file_uri: `private/${id}` }; }
      fs.writeFileSync(path.join(pub, id), bytes); return { file_url: `${o.cfg.publicUrl}/files/public/${id}` };
    }
    if (name === "CreateFileSignedUrl") {
      if (!actor) throw fail(401, "sign in first");
      const b = json(); const uri = String(b.file_uri || ""); if (!/^private\/[A-Za-z0-9._-]+$/.test(uri)) throw fail(400, "bad file_uri");
      const exp = Math.floor(Date.now() / 1000) + Math.min(Math.max(Number(b.expires_in) || 300, 30), 7 * 86400);
      return { signed_url: `${o.cfg.publicUrl}/files/${uri}?exp=${exp}&sig=${sign(uri, exp)}` };
    }
    if (name === "SendEmail") {
      if (!actor?.service) throw fail(403, "only backend functions may send email");
      if (!allowed("ALLOW_EMAIL")) throw fail(503, "blocked in safe mode: email");
      const b = json(); await sendEmail(b.to, b.subject, b.body); return { success: true };
    }
    if (name === "InvokeLLM") {
      if (!actor?.service) throw fail(403, "only backend functions may use the AI model");
      if (!allowed("ALLOW_LLM")) throw fail(503, "blocked in safe mode: AI model");
      return invokeLLM(json());
    }
    throw fail(404, `unknown integration ${name}`);
  }

  async function sendEmail(to: string, subject: string, body: string) {
    const key = o.env.RESEND_API_KEY; if (!key) throw fail(503, "email is not set up on this server");
    const html = /<[a-z][\s\S]*>/i.test(body || "") ? body : String(body || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\n/g, "<br>");
    const r = await f("https://api.resend.com/emails", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: o.env.EMAIL_FROM || "The System <no-reply@thesystemplatform.com>", to: Array.isArray(to) ? to : [to], subject, html }) });
    if (!r.ok) throw fail(502, `email provider refused: ${r.status}`);
  }

  async function invokeLLM(b: { prompt: string; response_json_schema?: any }) {
    const key = o.env.ANTHROPIC_API_KEY; if (!key) throw fail(503, "the AI model is not set up on this server");
    const model = o.env.LLM_MODEL || "claude-haiku-5-5";
    const payload: any = { model, max_tokens: 1500, messages: [{ role: "user", content: String(b.prompt || "") }] };
    if (b.response_json_schema) { payload.tools = [{ name: "respond", description: "Give the answer in the required shape.", input_schema: b.response_json_schema }]; payload.tool_choice = { type: "tool", name: "respond" }; }
    const r = await f("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify(payload) });
    if (!r.ok) throw fail(502, `AI provider refused: ${r.status}`);
    const j: any = await r.json();
    if (b.response_json_schema) return (j.content || []).find((c: any) => c.type === "tool_use")?.input ?? {};
    return (j.content || []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
  }

  /** GET /files/... : public files freely, private files only with a valid, unexpired signature. */
  function serve(pathname: string, query: URLSearchParams): { status: number; type?: string; stream?: fs.ReadStream; size?: number; file?: string; kind?: string } {
    const m = pathname.match(/^\/files\/(public|private)\/([A-Za-z0-9._-]+)$/); if (!m) return { status: 404 };
    const [, kind, nm] = m; const file = path.join(kind === "public" ? pub : priv, safeName(nm));
    if (kind === "private") {
      const exp = Number(query.get("exp")), sig = String(query.get("sig") || ""); const want = sign(`private/${nm}`, exp);
      if (!exp || exp < Date.now() / 1000 || sig.length !== want.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return { status: 403 };
    }
    if (!fs.existsSync(file)) return { status: 404 };
    return { status: 200, type: MIME[extOf(nm)] || "application/octet-stream", stream: fs.createReadStream(file), size: fs.statSync(file).size, file, kind };
  }
  return { handle, serve, sendEmail };
}
