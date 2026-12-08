#!/usr/bin/env bash
# Read-only: one screen on why prices might not be moving. Usage: sudo bash /opt/thesystem/tools/price-diag.sh
ENVF=/etc/thesystem/env; DBURL="$(grep -m1 '^DATABASE_URL=' "$ENVF" | cut -d= -f2-)"; DBURL="${DBURL%\'}"; DBURL="${DBURL#\'}"
q() { psql "$DBURL" -Atc "$1" 2>&1; }
echo "== now $(date -u +%T) UTC =="
echo "== newest 5 prices (age s) =="; q "select data->>'symbol', round(extract(epoch from now())-(data->>'synced_at')::bigint/1000) from e_quote_cache order by (data->>'synced_at')::bigint desc limit 5"
echo "== relay status row =="; q "select left(data::text,600) from e_relay_stream_status limit 2"
echo "== demo account row (no secrets) =="; q "select data->>'status', data->>'probe_fails', left(coalesce(data->>'session_error',''),120), data->>'session_verified_at', (data->>'fx_session_id') is not null, data->>'proxy_host' from e_fx_account where data->>'mt5_login'='1610132509'"
echo "== the two feed accounts (no secrets) =="; q "select '••••'||right(data->>'mt5_login',4), data->>'mt5_server', data->>'status', data->>'probe_fails', left(coalesce(data->>'session_error',''),100), data->>'session_verified_at' from e_fx_account where data->>'mt5_login' in ('1610132509','23052608')"
echo "== which symbols fail (last 5 min, count by symbol) =="; journalctl -u thesystem --since -5min --no-pager | grep unknown_symbol | grep -o 'bars/[A-Za-z0-9%]*' | sort | uniq -c | sort -rn | head -8
echo "== board session lines, last 15 min =="; journalctl -u thesystem --since -15min --no-pager | grep -E 'boardSession|renew session' | sed -E 's/^(Dec [0-9]+ [0-9:]+) [^ ]+ tsx\[[0-9]+\]: /\1 /' | cut -c1-200 | tail -8
echo "== log lines since 18:24 about relay/board/session/stream/renew (collapsed) =="
journalctl -u thesystem --since "18:24" --no-pager | grep -i -E 'relayStream|boardSession|ensureSession|createFxSession|renew|stream|workflows\]' | grep -v 'path=bars' | sed -E 's/^(Dec [0-9]+ [0-9:]+) [^ ]+ tsx\[[0-9]+\]: /\1 /' | cut -c1-220 | tail -25
