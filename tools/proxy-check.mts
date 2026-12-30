// Read-only: tests the shared member proxy directly, 8 times, spaced out. Prints the exit IP, timing and result. Never prints the proxy login or password.
// Usage: thesystem-run tools/proxy-check.mts
import { spawnSync } from "node:child_process";
const host = process.env.PROXY_HOST, port = process.env.PROXY_PORT, user = process.env.PROXY_USERNAME, pass = process.env.PROXY_PASSWORD;
if (!host || !port || !user || !pass) { console.log("PROXY_HOST / PORT / USERNAME / PASSWORD are not all set in this environment."); process.exit(0); }
console.log(`proxy host ${host}:${port} (credentials not shown)`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const targets = ["https://api.ipify.org", "https://fxrelayer.com:8443/"];
let fails = 0, total = 0;
for (let i = 1; i <= 8; i++) {
  for (const url of targets) {
    total++;
    const cfg = `proxy = "socks5h://${host}:${port}"\nproxy-user = "${user}:${pass}"\n`;
    const t0 = Date.now();
    const r = spawnSync("curl", ["-sS", "-m", "20", "-K", "-", "-w", "\n%{http_code}", url], { input: cfg, encoding: "utf8" });
    const ms = Date.now() - t0;
    const out = String(r.stdout || "").trim().split("\n");
    const code = out[out.length - 1];
    const why = String(r.stderr || "").replace(/\s+/g, " ").replace(new RegExp(String(pass).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"), "***").replace(new RegExp(String(user).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"), "***").slice(0, 120);
    const body = out.length > 1 ? out.slice(0, -1).join(" ").slice(0, 40) : "";
    const ok = r.status === 0 && code !== "000";
    if (!ok) fails++;
    console.log(`#${i} ${url.replace("https://", "").padEnd(24)} ${ok ? "OK  " : "FAIL"} http ${code} ${String(ms).padStart(5)}ms curl-exit ${r.status}${!ok && why ? " | " + why : ""}${url.includes("ipify") ? " exit-ip " + body : ""}`);
  }
  await sleep(4000);
}
console.log(`\nfailed ${fails} of ${total}`);
