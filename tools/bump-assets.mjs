// After editing files in web/dist/assets by hand: gives every edited file (and every file that points at it,
// all the way up) a NEW name and rewrites the pointers, so no browser or phone keeps an old copy.
// Usage: node tools/bump-assets.mjs <file> [<file> ...]   (names relative to web/dist/assets)
import fs from "node:fs"; import path from "node:path"; import zlib from "node:zlib";
const dist = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../web/dist");
const dir = path.join(dist, "assets");
const files = fs.readdirSync(dir).filter((f) => !f.endsWith(".gz") && fs.statSync(path.join(dir, f)).isFile());
const text = Object.fromEntries(files.map((f) => [f, fs.readFileSync(path.join(dir, f), "utf8")]));
const changed = new Set(process.argv.slice(2));
for (const f of changed) if (!text[f]) throw new Error("not found: " + f);
// everything that refers to a changed file must change too
let grew = true;
while (grew) {
  grew = false;
  for (const f of files) {
    if (changed.has(f)) continue;
    for (const c of [...changed]) if (text[f].includes(c)) { changed.add(f); grew = true; break; }
  }
}
const bump = (name) => {
  const m = name.match(/^(.*?)([a-z0-9])(\.[a-z]+)$/i);
  const c = m[2]; const n = c === "x" ? "b" : String.fromCharCode(c.charCodeAt(0) + 1);
  return m[1] + n + m[3];
};
const map = {}; for (const f of changed) map[f] = bump(f);
const rewrite = (s) => { for (const [o, n] of Object.entries(map)) s = s.split(o).join(n); return s; };
for (const f of changed) {
  fs.writeFileSync(path.join(dir, map[f]), rewrite(text[f]));
  fs.rmSync(path.join(dir, f)); fs.rmSync(path.join(dir, f + ".gz"), { force: true });
  fs.writeFileSync(path.join(dir, map[f] + ".gz"), zlib.gzipSync(fs.readFileSync(path.join(dir, map[f])), { level: 9 }));
}
for (const p of ["index.html", "sw.js", "manifest.json", "about.html", "privacy.html", "terms.html"]) {
  const fp = path.join(dist, p); if (!fs.existsSync(fp)) continue;
  const s = fs.readFileSync(fp, "utf8"); const r = rewrite(s);
  if (r !== s) { fs.writeFileSync(fp, r); fs.writeFileSync(fp + ".gz", zlib.gzipSync(r, { level: 9 })); }
}
console.log("renamed", Object.keys(map).length, "files");
