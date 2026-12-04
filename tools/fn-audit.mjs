// Lists what a backend function can reach: network calls, secrets, writes. Follows its imports.
// Usage: node tools/fn-audit.mjs name1 name2 ...      (or --all)
import fs from "node:fs"; import path from "node:path";
const root = path.resolve(new URL("../app", import.meta.url).pathname);
const seen = new Set();
function files(entry) {
  const out = []; const stack = [entry];
  while (stack.length) {
    const f = stack.pop(); if (seen.has(f) || !fs.existsSync(f)) continue; seen.add(f); out.push(f);
    const src = fs.readFileSync(f, "utf8");
    for (const m of src.matchAll(/(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g)) {
      let t = path.resolve(path.dirname(f), m[1]); for (const c of [t, t + ".ts", t + ".js", path.join(t, "index.ts")]) if (fs.existsSync(c) && fs.statSync(c).isFile()) { stack.push(c); break; }
    }
  }
  return out;
}
const PAT = {
  network: /\bfetch\s*\(|XMLHttpRequest|WebSocket\s*\(|Deno\.connect/,
  secrets: /secrets\.get\(\s*['"`]([A-Z0-9_]+)/g,
  integrations: /integrations\.Core\.(SendEmail|InvokeLLM|SendSMS)|SendEmail|sendEmail/,
  invokesOthers: /functions\.invoke\(\s*['"`]([A-Za-z0-9_]+)/g,
  writes: /\.(create|update|delete|bulkCreate|bulkUpdate|updateMany|deleteMany|upsert)\s*\(/,
};
const writeList = process.argv.includes("--write-safe-list");
const names = process.argv.slice(2).includes("--all") || writeList ? fs.readdirSync(path.join(root, "functions")) : process.argv.slice(2);
const dbOnly = [];
for (const n of names) {
  seen.clear(); const fs_ = files(path.join(root, "functions", n, "entry.ts")); let src = fs_.map((f) => fs.readFileSync(f, "utf8")).join("\n");
  const sec = [...src.matchAll(PAT.secrets)].map((m) => m[1]); const inv = [...src.matchAll(PAT.invokesOthers)].map((m) => m[1]);
  const flags = [PAT.network.test(src) && "NETWORK", sec.length && "SECRETS:" + [...new Set(sec)].join("+"), PAT.integrations.test(src) && "EMAIL/LLM", inv.length && "CALLS:" + [...new Set(inv)].join("+"), PAT.writes.test(src) && "writes-db"].filter(Boolean);
  const out = flags.filter((f) => f !== "writes-db");
  if (!out.length) dbOnly.push(n);
  if (!writeList) console.log(n.padEnd(28), flags.length ? flags.join("  ") : "read-only, no network");
}
if (writeList) {
  fs.writeFileSync(path.join(root, "safe-functions.json"), JSON.stringify({ note: "Functions that can only read and write this server's own database: no network, no secrets, no email, no calls to other functions. Made by tools/fn-audit.mjs --write-safe-list. Allowed in safe mode with SAFE_FUNCTIONS=@db-only.", dbOnly: dbOnly.sort() }, null, 2) + "\n");
  console.log(`wrote app/safe-functions.json: ${dbOnly.length} of ${names.length} functions are database-only`);
}
