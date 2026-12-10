// Read-only: asks the broker link what it says it can do, and prints only the parts about orders (kinds, pending, limit, price, expiry). No keys or accounts are printed.
// Usage: thesystem-run tools/relay-capabilities.mts
const res = await fetch("https://fxrelayer.com:8443/capabilities", { headers: { Authorization: `Bearer ${process.env.FXRELAYER_API_KEY}`, Accept: "application/json" }, signal: AbortSignal.timeout(30000) });
const t = await res.text();
console.log(`HTTP ${res.status}, ${t.length} chars`);
let j: any = null; try { j = JSON.parse(t); } catch {}
const hits: string[] = [];
const walk = (v: any, path: string) => {
  if (v && typeof v === "object") { for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k); return; }
  const line = `${path} = ${String(v)}`;
  if (/order|kind|pending|limit|stop|price|expir|trigger|type/i.test(line)) hits.push(line.slice(0, 200));
};
if (j) walk(j, ""); else hits.push(t.slice(0, 1500));
console.log(hits.slice(0, 80).join("\n") || "(nothing about orders in the answer)");
