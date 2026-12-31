// Runs the app's 32 workflow definitions on this server: timed jobs, jobs triggered by a record change,
// and jobs triggered by sign-up or login. Steps run in order and follow "then"/"switch" like Base44's engine.
// Expressions written as ${ ... } are evaluated with the real jq program, so they behave exactly as before.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Cron } from "croner";

export type RunFn = (name: string, req: { method: string; headers: Record<string, string>; body: Buffer }) => Promise<{ status: number; headers: Record<string, string>; body: Buffer }>;
export type Workflow = { name: string; description?: string; trigger?: any; definition: { do: Record<string, any>[] } };

export function parseJsonc(t: string): any {
  let out = "", i = 0, str = false;
  while (i < t.length) {
    const c = t[i];
    if (str) { out += c; if (c === "\\") { out += t[i + 1]; i++; } else if (c === '"') str = false; }
    else if (c === '"') { str = true; out += c; }
    else if (t.startsWith("//", i)) { while (i < t.length && t[i] !== "\n") i++; continue; }
    else if (t.startsWith("/*", i)) { i = t.indexOf("*/", i) + 2; continue; }
    else out += c;
    i++;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

export function loadWorkflows(dir: string): Workflow[] {
  return fs.readdirSync(dir).filter((f) => f.endsWith(".jsonc")).sort().map((f) => parseJsonc(fs.readFileSync(path.join(dir, f), "utf8")));
}

const isExpr = (s: any) => typeof s === "string" && /^\$\{[\s\S]*\}$/.test(s.trim());
export function evalExpr(expr: string, ctx: any): any {
  const prog = expr.trim().slice(2, -1).trim();
  const r = spawnSync("jq", ["-c", "-n", "--argjson", "ctx", JSON.stringify(ctx ?? {}), `$ctx | (${prog})`], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`expression failed: ${prog.slice(0, 80)} · ${String(r.stderr).trim().slice(0, 120)}`);
  return JSON.parse(r.stdout.trim().split("\n")[0] || "null");
}
export function resolve(v: any, ctx: any): any {
  if (isExpr(v)) return evalExpr(v, ctx);
  if (Array.isArray(v)) return v.map((x) => resolve(x, ctx));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolve(x, ctx)]));
  return v;
}
const isoMs = (d: string) => { const m = d.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/); if (!m) throw new Error(`bad wait ${d}`); return ((+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0)) * 1000; };

export type Logger = (line: string) => void;
export function createWorkflowEngine(o: { dir: string; run: RunFn; enabled: string[] | "all"; log?: Logger; waitScale?: number; now?: () => number }) {
  const log = o.log || ((l) => console.log(`[workflows] ${l}`));
  const wfs = loadWorkflows(o.dir);
  const on = (w: Workflow) => o.enabled === "all" || o.enabled.includes(w.name);
  const running = new Set<string>(); const jobs: Cron[] = []; const timers: any[] = [];
  const history: { at: string; workflow: string; ok: boolean; note: string }[] = [];

  async function runWorkflow(w: Workflow, trigger: any) {
    if (running.has(w.name)) { log(`${w.name}: previous run still going, skipped this tick`); return { skipped: true }; }
    running.add(w.name); const ctx: any = { trigger }; const steps = w.definition.do; const byName = new Map<string, any>(); const order: string[] = [];
    for (const s of steps) { const [k, v] = Object.entries(s)[0]; byName.set(k, v); order.push(k); }
    let cur: string | undefined = order[0]; let guard = 0; let note = "ok"; let ok = true;
    try {
      while (cur && cur !== "end" && guard++ < 50) {
        const st = byName.get(cur); if (!st) throw new Error(`unknown step ${cur}`);
        let next: string | undefined;
        if (st.call === "invoke_backend_function") {
          const fn = st.with.function_name; const args = resolve(st.with.args ?? {}, ctx);
          const r = await o.run(fn, { method: "POST", headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(args)) });
          let parsed: any = null; try { parsed = JSON.parse(r.body.toString("utf8")); } catch { parsed = r.body.toString("utf8"); }
          ctx[cur] = parsed;
          if (r.status >= 400) { ok = false; note = `${fn} -> ${r.status} ${JSON.stringify(parsed).slice(0, 120)}`; }
          next = st.then;
        } else if (st.switch) {
          const hit = st.switch.find((c: any) => !!resolve(c.when, ctx)); next = hit?.then;
        } else if (st.wait) {
          await new Promise((r) => setTimeout(r, isoMs(st.wait) * (o.waitScale ?? 1))); next = st.then;
        } else throw new Error(`step ${cur}: unsupported kind`);
        if (!next) { const i = order.indexOf(cur); next = order[i + 1] ?? "end"; }
        cur = next;
      }
    } catch (e: any) { ok = false; note = String(e?.message || e).slice(0, 200); }
    finally { running.delete(w.name); }
    history.push({ at: new Date().toISOString(), workflow: w.name, ok, note }); if (history.length > 500) history.shift();
    if (!ok) log(`${w.name}: ${note}`);
    return { ok, note };
  }

  function start() {
    for (const w of wfs.filter(on)) {
      const c = w.trigger?.config; if (!c) continue;
      if (c.trigger_type === "scheduled") {
        if (c.schedule_mode === "recurring" && c.cron_expression)
          jobs.push(new Cron(c.cron_expression, { timezone: c.timezone || "UTC", protect: true }, () => { runWorkflow(w, { scheduled: true }); }));
        else if (c.schedule_mode === "recurring" && c.interval_value) {
          const unit: any = { minutes: 60e3, hours: 3600e3, days: 86400e3 }[String(c.interval_unit).toLowerCase()] || 60e3;
          timers.push(setInterval(() => { runWorkflow(w, { scheduled: true }); }, Number(c.interval_value) * unit));
        } else if (c.schedule_mode === "one_time" && c.one_time_date) {
          const ms = new Date(c.one_time_date).getTime() - (o.now?.() ?? Date.now()); if (ms > 0) timers.push(setTimeout(() => { runWorkflow(w, { scheduled: true }); }, ms));
        }
      }
    }
    // After a restart the price stream would otherwise sit idle until the next five-minute mark. Start it a few seconds after boot
    // for the time left in this window, so it ends just before the scheduled run takes over (no overlap, no gap).
    const rs = wfs.filter(on).find((w) => w.name === "FXRelayer Live Stream");
    if (rs && o.waitScale === undefined) timers.push(setTimeout(() => {
      const left = 300000 - ((o.now?.() ?? Date.now()) % 300000) - 2000;
      if (left < 25000 || running.has(rs.name)) return;
      running.add(rs.name);
      o.run("relayStream", { method: "POST", headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify({ hold_ms: left })) })
        .catch(() => {}).finally(() => running.delete(rs.name));
    }, 6000));
    log(`started: ${wfs.filter(on).length} of ${wfs.length} workflows switched on`);
  }
  /** Called by the data layer when a record changes. */
  function onEntity(entity: string, event: "create" | "update" | "delete", data: any, old?: any) {
    for (const w of wfs.filter(on)) {
      const c = w.trigger?.config; if (c?.trigger_type !== "entity" || c.entity_name !== entity || !c.events?.includes(event)) continue;
      const trig = { event, entity_name: entity, id: data?.id, data, old_data: old ?? null };
      try { if (w.trigger.condition && !evalExpr(w.trigger.condition, { trigger: trig })) continue; } catch (e: any) { log(`${w.name}: condition error ${e.message}`); continue; }
      runWorkflow(w, trig);
    }
  }
  function onAuth(event: "signup" | "login", user: { user_id: string; email: string }) {
    for (const w of wfs.filter(on)) { const c = w.trigger?.config; if (c?.trigger_type === "app_user_auth" && c.events?.includes(event)) runWorkflow(w, { event, ...user }); }
  }
  return { start, stop: () => { jobs.forEach((j) => j.stop()); timers.forEach(clearTimeout); }, onEntity, onAuth, runWorkflow, workflows: wfs, history, running };
}
