// Read-only: asks the broker link (FXRelayer) what version it is and what it says is new or faster, from the standard
// places a service lists that. Prints only lines about version / speed / batching / streaming. No keys or accounts printed.
// Usage: thesystem-run tools/relay-whatsnew.mts
const base = "https://fxrelayer.com:8443";
const WORDS = /version|release|changelog|updated|batch|bulk|stream|websocket|ws_|socket|push|subscribe|cache|compress|gzip|keep.?alive|latency|perf|fast|rate|limit|concurren|pool|parallel|timeout|max_|session/i;
const paths = ["/version", "/health", "/status", "/capabilities", "/capabilities?verbose=true", "/changelog", "/releases", "/whatsnew", "/openapi.json", "/docs", "/v2/capabilities", "/metrics/summary"];
for (const p of paths) {
  try {
    const t0 = Date.now();
    const res = await fetch(base + p, { headers: { Authorization: `Bearer ${process.env.FXRELAYER_API_KEY}`, Accept: "application/json, text/plain, */*" }, signal: AbortSignal.timeout(20000) });
    const t = await res.text();
    console.log(`== ${p}: HTTP ${res.status}, ${t.length} chars, ${Date.now() - t0} ms`);
    if (res.status !== 200) continue;
    let j: any = null; try { j = JSON.parse(t); } catch {}
    const lines: string[] = [];
    const walk = (v: any, path: string) => {
      if (v && typeof v === "object") { for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k); return; }
      const line = `${path} = ${String(v)}`;
      if (WORDS.test(line)) lines.push(line.slice(0, 180));
    };
    if (j) walk(j, ""); else for (const l of t.split("\n")) if (WORDS.test(l)) lines.push(l.trim().slice(0, 180));
    console.log(lines.slice(0, 40).join("\n") || "(nothing on speed / version)");
  } catch (e: any) { console.log(`== ${p}: error ${String(e?.message || e).slice(0, 80)}`); }
}
