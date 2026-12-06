#!/usr/bin/env bash
# Sets which broker logins the safe-mode outbound gate lets the server open sessions for (comma list of MT5 login numbers).
# Login numbers are not secrets, so they are given on the command line.  Usage:  set-allowed-logins.sh 1610132509[,another]   (or "none")
# Restarts the app, then checks it is healthy.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run this as root."; exit 1; }
V="${1:?usage: set-allowed-logins.sh LOGIN[,LOGIN...]  (or none)}"; ENVF=/etc/thesystem/env
[ "$V" = "none" ] && V=""
[[ -z "$V" || "$V" =~ ^[0-9]+(,[0-9]+)*$ ]] || { echo "Only login numbers separated by commas, please. Nothing changed."; exit 1; }
sed -i "/^FX_ALLOWED_LOGINS=/d" "$ENVF"; printf "FX_ALLOWED_LOGINS='%s'\n" "$V" >> "$ENVF"; chown root:thesystem "$ENVF"; chmod 640 "$ENVF"
if [ -z "$V" ]; then echo "Allowed logins: none"; else echo "Allowed logins: $(echo "$V" | tr ',' '\n' | wc -l) saved"; fi
systemctl restart thesystem
for i in 1 2 3 4 5 6 7 8; do sleep 2; if curl -fs http://127.0.0.1:8080/health >/dev/null 2>&1; then echo "healthy: $(curl -s http://127.0.0.1:8080/health)"; exit 0; fi; done
echo "App did not come back healthy - tell Claude"; exit 1
