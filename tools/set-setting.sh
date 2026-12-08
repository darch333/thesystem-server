#!/usr/bin/env bash
# Sets one plain (non-secret) server setting in /etc/thesystem/env, restarts the app and checks it is healthy.
# Only settings on the list below can be set this way.   Usage:  set-setting.sh NAME VALUE
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run this as root."; exit 1; }
N="${1:?usage: set-setting.sh NAME VALUE}"; V="${2:?usage: set-setting.sh NAME VALUE}"; ENVF=/etc/thesystem/env
case "$N" in BACKGROUND_UNITS_PER_MINUTE|FX_ALLOWED_LOGINS|WORKFLOWS_ENABLED|RELAY_MAX_HOLD_S|RELAY_FLUSH_MS|RESET_EMAIL|OLD_LOGIN|PUBLIC_HOST|ALLOW_LLM|LLM_MODEL) ;; *) echo "That setting is not allowed here."; exit 1;; esac
[[ "$V" =~ ^[A-Za-z0-9,._\ -]*$ ]] || { echo "Only letters, numbers, spaces and , . _ - are allowed. Nothing changed."; exit 1; }
[ "$N" = WORKFLOWS_ENABLED ] && V="${V//_/ }"   # workflow names have spaces; type them with underscores
sed -i "/^${N}=/d" "$ENVF"; printf "%s='%s'\n" "$N" "$V" >> "$ENVF"; chown root:thesystem "$ENVF"; chmod 640 "$ENVF"
echo "Saved $N"; systemctl restart thesystem
for i in 1 2 3 4 5 6 7 8; do sleep 2; if curl -fs http://127.0.0.1:8080/health >/dev/null 2>&1; then echo "healthy: $(curl -s http://127.0.0.1:8080/health)"; exit 0; fi; done
echo "App did not come back healthy - tell Claude"; exit 1
