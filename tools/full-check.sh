#!/usr/bin/env bash
# One-command health check of the whole server. Read-only. Prints OK / WARN / FAIL per item, then a summary.
# Usage: sudo bash /opt/thesystem/tools/full-check.sh
ENVF=/etc/thesystem/env; N_OK=0; N_WARN=0; N_FAIL=0
ok() { echo "  OK    $*"; N_OK=$((N_OK+1)); }; warn() { echo "  WARN  $*"; N_WARN=$((N_WARN+1)); }; fail() { echo "  FAIL  $*"; N_FAIL=$((N_FAIL+1)); }
env_get() { grep -m1 "^$1=" "$ENVF" | cut -d= -f2- | sed "s/^'//; s/'$//"; }
DBURL="$(env_get DATABASE_URL)"; HOST="$(env_get PUBLIC_HOST)"; APP="$(env_get APP_ID)"
q() { psql "$DBURL" -Atc "$1" 2>/dev/null; }

echo "== 1. Services =="
for s in thesystem caddy postgresql; do systemctl is-active --quiet "$s" && ok "$s running" || fail "$s NOT running"; done
R="$(systemctl show thesystem -p NRestarts --value 2>/dev/null)"; [ "${R:-0}" -le 2 ] && ok "app restarts since last start: ${R:-0}" || warn "app restarted $R times since last start"
UP="$(systemctl show thesystem -p ActiveEnterTimestamp --value)"; echo "        app up since: $UP"
[ -f /var/run/reboot-required ] && warn "server wants a reboot" || ok "no reboot needed"
df -P / | awk 'NR==2{gsub("%","",$5); exit ($5>80)}' && ok "disk space fine ($(df -h / | awk 'NR==2{print $5" used"}'))" || warn "disk over 80% full"
free -m | awk 'NR==2{exit ($7<300)}' && ok "memory fine ($(free -m | awk 'NR==2{print $7" MB free"}'))" || warn "low free memory"

echo "== 2. Website and API =="
c() { curl -s -o /dev/null -w '%{http_code}' --max-time 15 "$1"; }
[ "$(c http://127.0.0.1:8080/health)" = 200 ] && ok "app health endpoint" || fail "app health endpoint"
for p in / /manifest.json /sw.js /about.html /privacy.html /terms.html; do [ "$(c https://$HOST$p)" = 200 ] && ok "https://$HOST$p" || fail "https://$HOST$p"; done
[ "$(c https://$HOST/api/apps/public/prod/public-settings/by-id/$APP)" = 200 ] && ok "public settings route" || warn "public settings route (not 200)"
ASSET="$(curl -s --max-time 15 https://$HOST/ | grep -o '/assets/[^"]*\.js' | head -1)"
[ -n "$ASSET" ] && [ "$(c https://$HOST$ASSET)" = 200 ] && ok "front-end bundle $ASSET" || fail "front-end bundle did not load"
cert_end="$(echo | openssl s_client -servername "$HOST" -connect "$HOST:443" 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)"
[ -n "$cert_end" ] && ok "HTTPS certificate valid until $cert_end" || fail "no HTTPS certificate"
for f in $(ls /var/lib/thesystem/files/public 2>/dev/null | grep '^static-' | head -3); do [ "$(c https://$HOST/files/public/$f)" = 200 ] && ok "file $f" || fail "file $f"; done

echo "== 3. Database =="
[ "$(q 'select 1')" = 1 ] && ok "database answers" || fail "database does not answer"
for t in e_user e_signal e_auto_copy_order e_trade_journal e_market_candle e_broker_symbol e_chart_availability e_push_subscription e_fx_account; do echo "        $t: $(q "select count(*) from $t") rows"; done
[ "$(q 'select count(*) from e_user')" -gt 100 ] && ok "members present" || fail "member count looks wrong"
[ "$(q "select count(*) from e_user where data->>'role'='admin'")" -ge 1 ] && ok "admin accounts present" || fail "no admin accounts"
[ "$(q 'select count(*) from auth_credentials')" -ge 1 ] && ok "login credentials table has rows" || warn "no stored passwords yet (sign-in by Google or old password)"
ls /var/backups/thesystem/*.dump >/dev/null 2>&1 && ok "latest backup: $(ls -1t /var/backups/thesystem/*.dump | head -1 | xargs basename)" || fail "no backups"
systemctl is-enabled --quiet thesystem-backup.timer && ok "nightly backup timer on" || fail "nightly backup timer off"

echo "== 4. Prices and charts =="
AGE="$(q "select round(extract(epoch from now())-max((data->>'synced_at')::bigint/1000)) from e_quote_cache")"
[ -n "$AGE" ] && [ "${AGE%.*}" -lt 120 ] && ok "newest price is ${AGE}s old" || warn "newest price is ${AGE:-unknown}s old (markets closed or stream down)"
Q="$(q "select count(*) from e_quote_cache where (data->>'synced_at')::bigint > (extract(epoch from now())-300)*1000")"; echo "        prices updated in the last 5 minutes: $Q"
echo "        symbols with a price: $(q 'select count(*) from e_quote_cache')"
for s in EURUSD XAUUSD GBPUSD; do L="$(q "select round(extract(epoch from now())-max((data->>'last_bar_ms')::bigint)/1000) from e_market_candle where data->>'symbol'='$s' and data->>'timeframe'='M1'")"; [ -n "$L" ] && [ "${L%.*}" -lt 600 ] && ok "$s M1 chart ends ${L}s ago" || warn "$s M1 chart ends ${L:-?}s ago"; done
echo "        instruments chartable: $(q "select count(*) from e_chart_availability where (data->>'chart_ok')='true'") of $(q 'select count(*) from e_chart_availability')"

echo "== 5. Logs: last 30 minutes =="
ERR="$(journalctl -u thesystem --since '30 min ago' --no-pager 2>/dev/null | grep -i -E 'error|exception|unhandled|FATAL' | grep -v -E 'safe mode|not forwarded|\[gate\]' | wc -l)"
[ "$ERR" -le 5 ] && ok "errors in log: $ERR" || warn "errors in log: $ERR (top lines below)"
[ "$ERR" -gt 0 ] && journalctl -u thesystem --since '30 min ago' --no-pager | grep -i -E 'error|exception|unhandled|FATAL' | grep -v -E 'safe mode|not forwarded|\[gate\]' | cut -c1-180 | sort | uniq -c | sort -rn | head -6
SLOW="$(journalctl -u thesystem --since '30 min ago' --no-pager 2>/dev/null | grep -c -E '\[fn\] .* [0-9]{5,}ms')"
[ "$SLOW" -le 3 ] && ok "functions over 10s: $SLOW" || { warn "functions over 10s: $SLOW (which ones, and how often)"; journalctl -u thesystem --since '30 min ago' --no-pager | grep -E '\[fn\] .* [0-9]{5,}ms' | sed -E 's/.*\[fn\] ([A-Za-z0-9_]+) ([0-9]+) ([0-9]+)ms.*/\1 HTTP \2/' | sort | uniq -c | sort -rn | head -8 | sed 's/^/        /'; }
journalctl -u thesystem --since '30 min ago' --no-pager 2>/dev/null | grep -q -E '\[fn\] (relayStream|barsBackfill|gapHealTop)' && ok "scheduled jobs are running (price stream, chart pulls)" || warn "no scheduled-job activity in 30 min"

echo "== 6. Safety (should all be as intended) =="
[ "$(env_get LIVE_MODE)" != true ] && ok "safe mode ON (no live trading from this server)" || warn "LIVE MODE IS ON"
echo "        broker logins allowed: $(env_get FX_ALLOWED_LOGINS)"
echo "        workflows enabled: $(env_get WORKFLOWS_ENABLED)"
TG="$(bash /opt/thesystem/tools/telegram-webhook.sh info 2>/dev/null | head -1)"; echo "        Telegram $TG"
echo "$TG" | grep -q "base44" && ok "Telegram still feeds Base44 (as intended until cutover)" || warn "Telegram does not point at Base44: $TG"

echo; echo "SUMMARY: $N_OK ok, $N_WARN warnings, $N_FAIL failures"; [ "$N_FAIL" = 0 ]
