#!/usr/bin/env bash
# Read-only: watches one symbol's stored price for 20 seconds and prints each change, so you can see how often it really updates.
# Usage: sudo bash /opt/thesystem/tools/quote-watch.sh [SYMBOL]     (default XAUUSD)
SYM="${1:-XAUUSD}"; ENVF=/etc/thesystem/env; DBURL="$(grep -m1 '^DATABASE_URL=' "$ENVF" | cut -d= -f2- | sed "s/^'//; s/'$//")"
echo "watching $SYM for 20 s (time | price | age of price in ms)"
last=""; n=0
for i in $(seq 1 80); do
  r="$(psql "$DBURL" -Atc "select data->>'mid', round(extract(epoch from now())*1000-(data->>'synced_at')::bigint), data->>'synced_at' from e_quote_cache where data->>'symbol'='$SYM' order by (data->>'synced_at')::bigint desc limit 1")"
  s="${r##*|}"
  if [ "$s" != "$last" ]; then last="$s"; n=$((n+1)); echo "$(date -u +%T.%3N) | $(echo "$r" | cut -d'|' -f1) | $(echo "$r" | cut -d'|' -f2) ms"; fi
  sleep 0.25
done
echo "changes seen in 20 s: $n"
