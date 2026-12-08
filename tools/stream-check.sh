#!/usr/bin/env bash
# Read-only: why might live prices be stale? Shows price ages, recent stream/workflow log lines, and the broker session state.
# Usage: sudo bash /opt/thesystem/tools/stream-check.sh
ENVF=/etc/thesystem/env; DBURL="$(grep -m1 '^DATABASE_URL=' "$ENVF" | cut -d= -f2- | sed "s/^'//; s/'$//")"
q() { psql "$DBURL" -Atc "$1" 2>/dev/null; }
echo "== now: $(date -u +%T) UTC =="
echo "== price age by symbol (newest 8, seconds) =="
q "select data->>'symbol', round(extract(epoch from now())-(data->>'synced_at')::bigint/1000), data->>'market_open' from e_quote_cache order by (data->>'synced_at')::bigint desc limit 8" | sed 's/|/  age=/; s/|/s  open=/'
echo "== stream/workflow log lines, last 40 min =="
journalctl -u thesystem --since '40 min ago' --no-pager | grep -i -E 'relay|live stream|workflows\]|stream' | cut -c1-220 | tail -25
echo "== broker session for the allowed demo account =="
q "select data->>'status', data->>'probe_fails', data->>'session_error', data->>'session_verified_at' from e_fx_account where data->>'mt5_login'='1610132509'"
echo "== blocked/refused lines, last 40 min =="
journalctl -u thesystem --since '40 min ago' --no-pager | grep -i -E '\[gate\]|refus|429|rate' | cut -c1-200 | sort | uniq -c | sort -rn | head -8
