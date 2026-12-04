import fs from "node:fs";
import http from "node:http";
import pg from "pg";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";

const cfg = loadConfig();
const pool = new pg.Pool({ connectionString: cfg.databaseUrl, max: 20 });
const meta = JSON.parse(fs.readFileSync(new URL("../db/entities.json", import.meta.url), "utf8"));
const rls = JSON.parse(fs.readFileSync(new URL("../db/rls.json", import.meta.url), "utf8"));
const app = createApp({ cfg, db: { query: (s, p) => pool.query(s, p) as any }, meta, rls });
http.createServer(app.handler).listen(cfg.port, "127.0.0.1", () =>
  console.log(`[server] listening on 127.0.0.1:${cfg.port} · ${cfg.liveMode ? "LIVE" : "SAFE MODE (nothing leaves this server)"}`));
