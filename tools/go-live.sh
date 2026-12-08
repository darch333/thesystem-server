#!/usr/bin/env bash
# Turns safe mode off (LIVE_MODE=true) and lifts the demo-account-only broker limit, so members' sessions, Telegram, push and email work.
# Does NOT enable timed jobs (WORKFLOWS_ENABLED is left alone) and cannot start the auto-execution engine (its switch is Off, its workflows are not enabled).
# Usage: go-live.sh on | off      (off = back to safe mode with only the demo account allowed)
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run this as root."; exit 1; }
ENVF=/etc/thesystem/env; cp "$ENVF" /etc/thesystem/env.before-golive 2>/dev/null || true
case "${1:-}" in
  on)  sed -i "/^LIVE_MODE=/d;/^FX_ALLOWED_LOGINS=/d" "$ENVF"; printf "LIVE_MODE='true'\nFX_ALLOWED_LOGINS=''\n" >> "$ENVF"; echo "Safe mode OFF, all member logins allowed";;
  off) sed -i "/^LIVE_MODE=/d;/^FX_ALLOWED_LOGINS=/d" "$ENVF"; printf "FX_ALLOWED_LOGINS='1610132509'\n" >> "$ENVF"; echo "Safe mode back ON, demo account only";;
  *) echo "usage: go-live.sh on|off"; exit 1;;
esac
chown root:thesystem "$ENVF"; chmod 640 "$ENVF"; systemctl restart thesystem
for i in 1 2 3 4 5 6 7 8 9 10; do sleep 2; if curl -fs http://127.0.0.1:8080/health >/dev/null 2>&1; then echo "healthy: $(curl -s http://127.0.0.1:8080/health)"; exit 0; fi; done
echo "App did not come back healthy - tell Claude"; exit 1
