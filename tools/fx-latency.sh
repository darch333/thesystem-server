#!/usr/bin/env bash
# Read-only: how far this server is from FXRelayer. Five timed requests (no key sent, no account touched) and the route's first hops.
echo "== from this server to fxrelayer.com:8443 (5 tries) =="
for i in 1 2 3 4 5; do curl -s -o /dev/null -m 10 -w "  connect %{time_connect}s  tls %{time_appconnect}s  first-byte %{time_starttransfer}s  total %{time_total}s  (HTTP %{http_code})\n" https://fxrelayer.com:8443/ ; done
echo "== where fxrelayer.com is =="
getent hosts fxrelayer.com | head -1
ping -c 3 -q fxrelayer.com 2>/dev/null | tail -2
