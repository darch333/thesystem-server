// Starts the Deno host and forwards function calls to it. Each call gets the headers a Base44 function expects,
// pointed back at this server, so the unchanged function code reads and writes through our data layer.
import { spawn, type ChildProcess } from "node:child_process";
import type { Deps } from "./app.ts";

type Run = NonNullable<Deps["runFunction"]>;

export function startRunner(opts: { functionsDir: string; denoBin: string; hostScript: string; importMap: string; apiUrl: string; hostPort: number; signServiceToken: () => string; env: NodeJS.ProcessEnv; }): { run: Run; stop: () => void } {
  let child: ChildProcess | null = null; let stopped = false;
  const boot = () => {
    child = spawn(opts.denoBin, ["run", "--allow-all", "--import-map", opts.importMap, opts.hostScript], {
      env: { ...opts.env, FUNCTIONS_DIR: opts.functionsDir, HOST_PORT: String(opts.hostPort) }, stdio: ["ignore", "inherit", "inherit"],
    });
    child.on("exit", (code) => { if (!stopped) { console.error(`[runner] functions host exited (${code}); restarting in 2s`); setTimeout(boot, 2000); } });
  };
  boot();
  const run: Run = async (name, req) => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (!["host", "connection", "content-length", "base44-service-authorization", "base44-app-id", "base44-api-url"].includes(k.toLowerCase())) headers[k] = v;
    headers["Base44-App-Id"] = opts.env.APP_ID || "thesystem";
    headers["Base44-Api-Url"] = opts.apiUrl;
    headers["Base44-Service-Authorization"] = `Bearer ${opts.signServiceToken()}`;
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 5 * 60_000);
    try {
      const r = await fetch(`http://127.0.0.1:${opts.hostPort}/run/${encodeURIComponent(name)}`, { method: req.method, headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : req.body, signal: ctl.signal });
      const out: Record<string, string> = { "Content-Type": r.headers.get("content-type") || "application/json" };
      return { status: r.status, headers: out, body: Buffer.from(await r.arrayBuffer()) };
    } catch (e: any) {
      return { status: 502, headers: { "Content-Type": "application/json" }, body: Buffer.from(JSON.stringify({ error: `function host unreachable: ${e?.message || e}` })) };
    } finally { clearTimeout(timer); }
  };
  return { run, stop: () => { stopped = true; child?.kill(); } };
}
