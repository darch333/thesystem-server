#!/usr/bin/env bash
# Installs dependencies, restarts the app, and WAITS until it is healthy before reporting.
# Normally run through the deploy-thesystem command, which pulls the latest code first.
#   deploy.sh --install   writes /usr/local/bin/deploy-thesystem so that it pulls, then runs this file (so this file updates itself)
set -euo pipefail
NEW=/opt/thesystem
if [ "${1:-}" = "--install" ]; then
  cat > /usr/local/bin/deploy-thesystem <<EOF
#!/usr/bin/env bash
set -euo pipefail
cd $NEW
GIT_SSH_COMMAND="ssh -i /root/.ssh/deploy_key" git pull -q
exec bash $NEW/tools/deploy.sh
EOF
  chmod 755 /usr/local/bin/deploy-thesystem; echo "deploy-thesystem updated."; exit 0
fi
cd "$NEW"
npm install --omit=dev --no-audit --no-fund 2>&1 | tail -1
chown -R root:root "$NEW"; chmod -R go+rX,go-w "$NEW"
systemctl restart thesystem
for i in $(seq 1 40); do sleep 1; if curl -fsS http://127.0.0.1:8080/health 2>/dev/null | grep -q '"ok":true'; then ok=1; break; fi; done
git log --oneline | head -1
if [ "${ok:-0}" = 1 ]; then echo "healthy after ${i}s: $(curl -s http://127.0.0.1:8080/health)"; else echo "NOT HEALTHY after 40s. Last log lines:"; journalctl -u thesystem -n 12 --no-pager; exit 1; fi
