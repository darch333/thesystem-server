#!/bin/bash
# Read-only: codec of each onboarding video, a middle-of-file range, a full download, and the web server's compression settings.
D=/var/lib/thesystem/files/public
for f in static-2adf92e1dc28cae3 static-b10cad76a874814a static-83295f387d0691b7; do
  echo "== $f =="
  echo -n "codecs: "; head -c 30000 $D/$f.mp4 | strings | grep -o -E "avc1|hvc1|hev1|av01|vp09|mp4a|ftyp[a-z0-9]*" | sort -u | tr '\n' ' '; echo
  SZ=$(stat -c %s $D/$f.mp4); echo "file size $SZ"
  echo -n "mid range: "; curl -s -o /dev/null -w "%{http_code} got %{size_download}B (asked 1000)\n" -H "Range: bytes=1000000-1000999" https://thesystemplatform.com/files/public/$f.mp4
  echo -n "full GET : "; curl -s -o /dev/null -w "%{http_code} got %{size_download}B in %{time_total}s enc=%{content_type}\n" -H "Accept-Encoding: gzip, br" https://thesystemplatform.com/files/public/$f.mp4
  echo -n "headers  : "; curl -s -o /dev/null -D - -H "Accept-Encoding: gzip, br" -H "Range: bytes=0-" https://thesystemplatform.com/files/public/$f.mp4 | grep -i -E "^HTTP|content-encoding|content-length|content-range|transfer-encoding" | tr -d '\r' | tr '\n' ' '; echo
done
echo "== Caddyfile =="; cat /etc/caddy/Caddyfile 2>/dev/null | head -40
