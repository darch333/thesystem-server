#!/usr/bin/env bash
# Builds the app's screens from the app's source folder and drops them in web/dist, ready to serve.
# Usage: tools/build-web.sh /path/to/the-app-source
# The screens talk to whichever server they are opened from, so the same build works anywhere.
set -euo pipefail
SRC="${1:?give the path to the app source}"
APP_ID="${APP_ID:-6a74f2003f7b0b8c2e11b5c5}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
( cd "$SRC" && [ -d node_modules ] || npm ci --no-audit --no-fund; cd "$SRC" && VITE_BASE44_APP_ID="$APP_ID" npx vite build --sourcemap=false )
rm -rf "$HERE/web/dist"; mkdir -p "$HERE/web"; cp -r "$SRC/dist" "$HERE/web/dist"
node -e '
const fs=require("fs"),path=require("path"),zlib=require("zlib");
const walk=d=>fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(d,e.name)):[path.join(d,e.name)]);
let n=0; for(const f of walk(process.argv[1])) if(/\.(html|js|mjs|css|json|svg|webmanifest|txt)$/.test(f)){fs.writeFileSync(f+".gz",zlib.gzipSync(fs.readFileSync(f),{level:9}));n++}
console.log("pre-compressed",n,"files")' "$HERE/web/dist"
echo "built web/dist from $SRC"
