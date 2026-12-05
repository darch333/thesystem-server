// For each function that can reach the outside, lists WHAT it can do out there, so features are switched on in safe order.
// Usage: node tools/fn-classify.mjs            (table)      node tools/fn-classify.mjs --json
import fs from "node:fs"; import path from "node:path";
const root = path.resolve(new URL("../app", import.meta.url).pathname);
const seen = new Set();
function files(entry) { const out = [], st = [entry]; while (st.length) { const f = st.pop(); if (seen.has(f) || !fs.existsSync(f)) continue; seen.add(f); out.push(f); const src = fs.readFileSync(f, "utf8");
  for (const m of src.matchAll(/(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g)) { const t = path.resolve(path.dirname(f), m[1]); for (const c of [t, t + ".ts", t + ".js", path.join(t, "index.ts")]) if (fs.existsSync(c) && fs.statSync(c).isFile()) { st.push(c); break; } } } return out; }
const CAPS = {
  "OPENS-SESSION": /ensureSession|openSession|method:\s*['"]POST['"][^}]{0,120}\/sessions['"`]|\/sessions['"`]\s*,\s*\{[^}]{0,80}POST|post\(\s*['"`]\/sessions['"`]/i,
  "SESSION-READ": /\/sessions\/\$\{|\/sessions\/['"`]/,
  "TRADES": /['"`]\/orders|\/positions|placeOrder|closePosition|modifyPosition|sendOrder/,
  "NEWS": /\/news\/forex/, "HISTORY": /['"`]\/history['"`?\/]|\/bars\//,
  "TELEGRAM": /api\.telegram\.org|sendTelegram|telegram/i, "PUSH": /web-?push|sendNotification|pushSubscription.*send|sendPush/i,
  "EMAIL": /integrations\.Core\.SendEmail|SendEmail/, "STEEL": /steel\.dev|STEEL_API_KEY/, "PROXY": /PROXY_HOST|PROXYPOOL2|proxyUrl/,
  "OTHER-FETCH": /\bfetch\s*\(/, "CALLS-FUNCTIONS": /functions\.invoke\(\s*['"`]([A-Za-z0-9_]+)/g,
};
const safe = new Set(JSON.parse(fs.readFileSync(path.join(root, "safe-functions.json"), "utf8")).dbOnly);
const rows = [];
for (const n of fs.readdirSync(path.join(root, "functions")).sort()) {
  if (safe.has(n)) continue; seen.clear();
  const src = files(path.join(root, "functions", n, "entry.ts")).map((f) => fs.readFileSync(f, "utf8")).join("\n");
  const caps = []; for (const [k, re] of Object.entries(CAPS)) { if (k === "CALLS-FUNCTIONS") { const c = [...new Set([...src.matchAll(re)].map((m) => m[1]))]; if (c.length) caps.push("calls:" + c.join("+")); } else if (re.test(src)) caps.push(k); }
  rows.push({ name: n, caps });
}
if (process.argv.includes("--json")) console.log(JSON.stringify(rows, null, 1));
else for (const r of rows) console.log(r.name.padEnd(28), r.caps.join(" "));
