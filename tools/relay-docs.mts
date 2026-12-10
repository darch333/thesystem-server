// Read-only: looks for the broker link's own order documentation (a few standard doc addresses) and prints only the lines about order kinds / pending / limit. No keys or accounts are printed.
// Usage: thesystem-run tools/relay-docs.mts
for (const p of ["/openapi.json", "/openapi.yaml", "/docs", "/api-docs", "/swagger.json", "/v1/openapi.json", "/schema", "/capabilities?verbose=true", "/orders/schema"]) {
  try {
    const res = await fetch(`https://fxrelayer.com:8443${p}`, { headers: { Authorization: `Bearer ${process.env.FXRELAYER_API_KEY}`, Accept: "application/json, text/plain, */*" }, signal: AbortSignal.timeout(20000) });
    const t = await res.text();
    console.log(`== ${p}: HTTP ${res.status}, ${t.length} chars`);
    if (res.status !== 200) continue;
    const lines = t.replace(/[,{}\[\]]/g, "\n").split("\n").map((l) => l.trim()).filter((l) => /kind|pending|limit|trigger|stop_limit|price|expir|buy_limit|sell_limit/i.test(l));
    console.log(lines.slice(0, 60).map((l) => l.slice(0, 160)).join("\n") || "(nothing about order kinds)");
  } catch (e: any) { console.log(`== ${p}: error ${String(e?.message || e).slice(0, 80)}`); }
}
