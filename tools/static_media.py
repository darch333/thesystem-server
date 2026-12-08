#!/usr/bin/env python3
"""The images and videos built into the front end (logos, tutorial videos, partner logos).
Each Base44 address in tools/static-media.txt maps to a fixed local name:  static-<first 16 hex of sha256(url)><ext>
  python3 tools/static_media.py rewrite <front-end source dir>   -> replaces the addresses in the source with /files/public/<name>
`tools/move-files.mts --static` downloads the same list to the same names on the server."""
import hashlib, os, re, sys
def local(url):
    ext = os.path.splitext(url.split('?')[0])[1].lower()
    ext = ext if re.fullmatch(r'\.[a-z0-9]{1,5}', ext) else ''
    return f"/files/public/static-{hashlib.sha256(url.encode()).hexdigest()[:16]}{ext}"
if __name__ == '__main__' and len(sys.argv) == 3 and sys.argv[1] == 'rewrite':
    here = os.path.dirname(os.path.abspath(__file__))
    urls = sorted({u.strip() for u in open(os.path.join(here, 'static-media.txt')) if u.strip()}, key=len, reverse=True)
    n = 0
    for root, _, files in os.walk(sys.argv[2]):
        if 'node_modules' in root or '/dist' in root: continue
        for f in files:
            if not f.endswith(('.js', '.jsx', '.html', '.json', '.css')): continue
            p = os.path.join(root, f)
            s = open(p, encoding='utf8').read(); t = s
            for u in urls: t = t.replace(u, local(u))
            if t != s: open(p, 'w', encoding='utf8').write(t); n += 1
    print(f"rewrote {n} file(s)")
