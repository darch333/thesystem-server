// Read-only: lists every proxy this server is configured with (host:port only, never logins) and tests a plain connection through each.
// Opens no broker session and touches no account. Usage: thesystem-run tools/proxy-pool-check.mts
import { spawnSync } from "node:child_process";
import { parseProxyPool } from "../app/shared/fxrelayer/proxyPools.ts";
const entries: { label: string; proto: string; host: string; port: string; user: string; pass: string }[] = [];
const h = process.env.PROXY_HOST, p = process.env.PROXY_PORT, u = process.env.PROXY_USERNAME, w = process.env.PROXY_PASSWORD;
if (h && p) entries.push({ label: "SHARED (members)", proto: "socks5h", host: h, port: p, user: u || "", pass: w || "" });
for (const [i, e] of parseProxyPool(process.env.PROXYPOOL2).entries()) {
  const m = e.url.match(/^http:\/\/(.*)@([^@]+):(\d+)$/);
  const cred = m ? m[1] : ""; const c = cred.indexOf(":");
  entries.push({ label: `POOL2 #${i + 1}`, proto: "http", host: e.host, port: String(e.port), user: c > -1 ? cred.slice(0, c) : cred, pass: c > -1 ? cred.slice(c + 1) : "" });
}
console.log(`proxies configured: ${entries.length}`);
const mask = (s: string) => s.length <= 4 ? "****" : s.slice(0, 2) + "…" + s.slice(-2);
for (const e of entries) {
  const cfg = `proxy = "${e.proto}://${e.host}:${e.port}"\nproxy-user = "${e.user}:${e.pass}"\n`;
  const t0 = Date.now();
  const r = spawnSync("curl", ["-sS", "-m", "20", "-K", "-", "-w", "\n%{http_code}", "https://api.ipify.org"], { input: cfg, encoding: "utf8" });
  const out = String(r.stdout || "").trim().split("\n"); const code = out[out.length - 1];
  const ok = r.status === 0 && code === "200";
  const why = String(r.stderr || "").replace(/\s+/g, " ");
  const safe = [e.user, e.pass].filter((x) => x && x.length > 2).reduce((s, x) => s.split(x).join("***"), why).slice(0, 110);
  console.log(`${e.label.padEnd(18)} ${e.host}:${e.port} user ${mask(e.user)}  ${ok ? "OK exit-ip " + out.slice(0, -1).join(" ").slice(0, 20) : "FAIL " + safe}  ${Date.now() - t0}ms`);
}
