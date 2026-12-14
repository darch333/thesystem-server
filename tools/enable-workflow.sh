#!/usr/bin/env bash
# Adds ONE workflow to the WORKFLOWS_ENABLED list without disturbing the others, restarts the app and checks it is healthy.
# Usage:  sudo bash /opt/thesystem/tools/enable-workflow.sh "News Alerts Push"
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run this as root."; exit 1; }
N="${1:?usage: enable-workflow.sh \"Workflow Name\"}"; ENVF=/etc/thesystem/env
[ -f "/opt/thesystem/app/workflows/$N.jsonc" ] || { echo "No workflow file named '$N'. Nothing changed."; exit 1; }
CUR="$(sed -n "s/^WORKFLOWS_ENABLED='\(.*\)'$/\1/p" "$ENVF" | head -1)"
case ",$CUR," in *",$N,"*) echo "Already enabled."; exit 0;; esac
NEW="${CUR:+$CUR,}$N"
sed -i "/^WORKFLOWS_ENABLED=/d" "$ENVF"; printf "WORKFLOWS_ENABLED='%s'\n" "$NEW" >> "$ENVF"; chown root:thesystem "$ENVF"; chmod 640 "$ENVF"
echo "Enabled: $N"; systemctl restart thesystem
for i in 1 2 3 4 5 6 7 8; do sleep 2; if curl -fs http://127.0.0.1:8080/health >/dev/null 2>&1; then echo "healthy: $(curl -s http://127.0.0.1:8080/health)"; exit 0; fi; done
echo "App did not come back healthy - tell Claude"; exit 1
