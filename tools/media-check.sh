#!/bin/bash
# Read-only: every /files/public/static-* file the front end uses — does it exist, and does the live site serve it? Prints only problems plus a count.
cd /opt/thesystem/web/dist || exit 1
bad=0; n=0
for f in $(grep -rhoE "/files/public/static-[a-f0-9]+\.[a-z0-9]+" . --include=*.js --include=*.html --include=*.css | sort -u); do
  n=$((n+1))
  code=$(curl -s -o /dev/null -w "%{http_code}" -H "Range: bytes=0-9" "https://thesystemplatform.com$f")
  if [ "$code" != "200" ] && [ "$code" != "206" ]; then bad=$((bad+1)); echo "MISSING $code $f $(ls /var/lib/thesystem/files/public/$(basename $f) 2>&1 | cut -c1-60)"; fi
done
echo "checked $n files, $bad problems"
