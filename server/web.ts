// Serves the built app screens (the files in web/dist) from this same server, so the screens and the
// data share one address. Unknown paths get index.html so the app's own page routing works.
import fs from "node:fs";
import path from "node:path";
import type http from "node:http";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".ico": "image/x-icon", ".mp4": "video/mp4", ".woff": "font/woff", ".woff2": "font/woff2",
  ".ttf": "font/ttf", ".txt": "text/plain; charset=utf-8", ".map": "application/json",
};
const COMPRESSIBLE = new Set([".html", ".js", ".mjs", ".css", ".json", ".svg", ".webmanifest", ".txt"]);

export function createWebServer(dir: string) {
  const root = path.resolve(dir);
  const exists = () => fs.existsSync(path.join(root, "index.html"));
  function fileFor(pathname: string): string | null {
    let rel: string;
    try { rel = decodeURIComponent(pathname); } catch { return null; }
    const full = path.resolve(root, "." + path.posix.normalize("/" + rel));
    if (full !== root && !full.startsWith(root + path.sep)) return null;      // never leave the folder
    try { const st = fs.statSync(full); if (st.isFile()) return full; } catch { /* not a file */ }
    return null;
  }
  /** Returns true when it answered the request. */
  function serve(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    if (!exists() || !["GET", "HEAD"].includes(req.method || "")) return false;
    const pathname = new URL(req.url || "/", "http://x").pathname;
    let file = fileFor(pathname === "/" ? "/index.html" : pathname);
    let spa = false;
    if (!file) {
      if (path.extname(pathname)) { res.statusCode = 404; res.end("Not found"); return true; } // a missing asset is a 404, not the app
      file = path.join(root, "index.html"); spa = true;
    }
    const ext = path.extname(file).toLowerCase();
    const headers: Record<string, string> = { "Content-Type": TYPES[ext] || "application/octet-stream", "X-Content-Type-Options": "nosniff", Vary: "Accept-Encoding" };
    const immutable = pathname.startsWith("/assets/") && !spa;
    headers["Cache-Control"] = immutable ? "public, max-age=31536000, immutable" : "no-cache";
    let send = file;
    if (COMPRESSIBLE.has(ext) && /\bgzip\b/.test(String(req.headers["accept-encoding"] || "")) && fs.existsSync(file + ".gz")) { send = file + ".gz"; headers["Content-Encoding"] = "gzip"; }
    const st = fs.statSync(send); headers["Content-Length"] = String(st.size);
    res.writeHead(200, headers);
    if (req.method === "HEAD") { res.end(); return true; }
    fs.createReadStream(send).pipe(res);
    return true;
  }
  return { serve, exists };
}
