// Live updates: the app's screens subscribe to an entity and are told when a record is created, changed or deleted.
// Each subscriber only receives records their access rule lets them read.
import type http from "node:http";
import { Server } from "socket.io";
import { verifyToken } from "./auth.ts";
import { matchRule, type Actor } from "./rls.ts";
import type { Db } from "./store.ts";

export function attachRealtime(server: http.Server, o: { appId: string; jwtSecret: string; db: Db; rls: Record<string, any>; meta: Record<string, any>; allowedOrigins: string[] }) {
  const io = new Server(server, { path: "/ws-user-apps/socket.io/", transports: ["websocket"], cors: { origin: o.allowedOrigins.includes("*") ? true : o.allowedOrigins } });
  const actors = new Map<string, Actor>();
  io.use(async (socket, next) => {
    try {
      const tok = String(socket.handshake.query.token || "");
      let actor: Actor = null;
      if (tok) {
        const p = verifyToken(tok, o.jwtSecret);
        if (p?.service) actor = { service: true };
        else if (p?.sub) { const { rows } = await o.db.query(`SELECT id, data FROM e_user WHERE id=$1`, [p.sub]); if (rows[0]) actor = { id: rows[0].id, role: rows[0].data?.role || "user" }; }
      }
      actors.set(socket.id, actor); next();
    } catch (e: any) { next(e); }
  });
  io.on("connection", (socket) => {
    socket.on("join", (room: string) => { const m = String(room).match(/^entities:([^:]+):([A-Za-z0-9_]+)$/); if (m && m[1] === o.appId && o.meta[m[2]]) socket.join(room); });
    socket.on("leave", (room: string) => socket.leave(room));
    socket.on("disconnect", () => actors.delete(socket.id));
  });
  /** Hook for the data layer. */
  function publish(entity: string, type: string, row: any) {
    const room = `entities:${o.appId}:${entity}`;
    const sockets = io.sockets.adapter.rooms.get(room); if (!sockets?.size) return;
    const msg = JSON.stringify({ type, data: row, id: row?.id, timestamp: new Date().toISOString() });
    for (const sid of sockets) {
      const actor = actors.get(sid) ?? null;
      let ok = false; try { ok = matchRule(o.rls[entity]?.read, actor, row); } catch { ok = false; }
      if (ok) io.to(sid).emit("update_model", { room, data: msg });
    }
  }
  return { io, publish, close: () => io.close() };
}
