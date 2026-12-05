#!/usr/bin/env bash
# Lockdown stage 2: run the app as a limited user ("thesystem") instead of root,
# with its code read-only to it and its secrets in a file only it can read.
# It tests everything BEFORE switching, and switches back by itself if the app does not come up healthy.
# Safe to run twice. Never touches Base44.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run this as root."; exit 1; }
fail() { echo; echo "STOPPED: $*"; echo "Nothing was switched. The app is still running as before."; exit 1; }

OLD=/root/thesystem-server; OLDENV=/root/.thesystem.env
NEW=/opt/thesystem; ENVF=/etc/thesystem/env; DATA=/var/lib/thesystem
[ -d "$NEW/.git" ] || [ -d "$OLD/.git" ] || fail "cannot find the app folder"
[ -f "$ENVF" ] || [ -f "$OLDENV" ] || fail "cannot find the settings file"

echo "1/7  Making the limited user"
id thesystem >/dev/null 2>&1 || useradd --system --home-dir "$DATA/home" --shell /usr/sbin/nologin thesystem
mkdir -p "$DATA/files" "$DATA/home" "$DATA/deno"; chown -R thesystem:thesystem "$DATA"; chmod 750 "$DATA"

echo "2/7  Copying the app to $NEW (read-only for the app itself)"
[ -d "$NEW" ] || cp -a "$OLD" "$NEW"
chown -R root:root "$NEW"; chmod -R go+rX,go-w "$NEW"

echo "3/7  Moving the settings and secrets to $ENVF (only root and the app can read it)"
mkdir -p /etc/thesystem; chown root:thesystem /etc/thesystem; chmod 750 /etc/thesystem
[ -f "$ENVF" ] || cp "$OLDENV" "$ENVF"
chown root:thesystem "$ENVF"; chmod 640 "$ENVF"

echo "4/7  Checking the app can do its job as the limited user (nothing is switched yet)"
DENO="$(grep -E '^DENO_BIN=' "$ENVF" | tail -1 | cut -d= -f2- | tr -d "'\"" || true)"; DENO="${DENO:-$(command -v deno || true)}"
[ -n "$DENO" ] && [ -x "$DENO" ] || fail "cannot find Deno"
if [[ "$DENO" == /root/* ]]; then install -m 755 "$DENO" /usr/local/bin/deno; DENO=/usr/local/bin/deno
  sed -i '/^DENO_BIN=/d' "$ENVF"; printf "\nDENO_BIN='%s'\n" "$DENO" >> "$ENVF"; fi
runuser -u thesystem -- "$DENO" --version >/dev/null 2>&1 || fail "the limited user cannot run Deno at $DENO"
runuser -u thesystem -- bash -c "cd $NEW && set -a && . $ENVF && set +a && node -e \"
const pg=require('pg');const p=new pg.Pool({connectionString:process.env.DATABASE_URL,max:1});
p.query('select count(*)::int n from e_user').then(r=>{console.log('     database reachable, members:',r.rows[0].n);return p.end()}).catch(e=>{console.error('     '+e.message);process.exit(1)})\"" \
  || fail "the limited user cannot reach the database"
runuser -u thesystem -- touch "$DATA/files/.write-test" || fail "the limited user cannot write to $DATA/files"; rm -f "$DATA/files/.write-test"

echo "5/7  Switching the app to the limited user"
mkdir -p /etc/systemd/system/thesystem.service.d
[ -f /etc/systemd/system/thesystem.service.d/override.conf ] && cp /etc/systemd/system/thesystem.service.d/override.conf /root/override.conf.bak || true
cat > /etc/systemd/system/thesystem.service.d/override.conf <<EOF
[Service]
User=thesystem
Group=thesystem
WorkingDirectory=$NEW
EnvironmentFile=
EnvironmentFile=$ENVF
ExecStart=
ExecStart=$NEW/node_modules/.bin/tsx server/main.ts
Environment=HOME=$DATA/home
Environment=DENO_DIR=$DATA/deno
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$DATA
EOF
systemctl daemon-reload; systemctl restart thesystem

echo "6/7  Waiting for the app to come back healthy"
ok=0; for i in $(seq 1 30); do sleep 1; if curl -fsS http://127.0.0.1:8080/health 2>/dev/null | grep -q '"ok":true'; then ok=1; break; fi; done
if [ "$ok" != 1 ]; then
  echo "The app did not come up healthy as the limited user. Putting everything back the way it was."
  journalctl -u thesystem -n 15 --no-pager | sed 's/^/     /'
  rm -f /etc/systemd/system/thesystem.service.d/override.conf; systemctl daemon-reload; systemctl restart thesystem; sleep 6
  curl -fsS http://127.0.0.1:8080/health || true; echo; echo "ROLLED BACK. Send me the lines above."; exit 1
fi
PID="$(systemctl show -p MainPID --value thesystem)"; WHO="$(ps -o user= -p "$PID" | tr -d ' ')"
[ "$WHO" = thesystem ] || echo "WARNING: the app is running as '$WHO', not thesystem"
sleep 3; pgrep -u thesystem -f functionHost >/dev/null && echo "     function runner is up, as the limited user" || echo "     (function runner not seen yet; it starts on first use)"

echo "7/7  Short commands for later, and tidying the old copies"
cat > /usr/local/bin/deploy-thesystem <<EOF
#!/usr/bin/env bash
# Pull the latest code from GitHub, install, restart, and show it is healthy.
set -euo pipefail
cd $NEW
GIT_SSH_COMMAND="ssh -i /root/.ssh/deploy_key" git pull -q
npm install --omit=dev --no-audit --no-fund 2>&1 | tail -1
chown -R root:root $NEW; chmod -R go+rX,go-w $NEW
systemctl restart thesystem; sleep 7
git log --oneline | head -1; curl -s http://127.0.0.1:8080/health; echo
EOF
cat > /usr/local/bin/thesystem-run <<EOF
#!/usr/bin/env bash
# Run one of the app's tools with the app's settings, e.g.  thesystem-run tools/set-password.mts someone@example.com
set -a; . $ENVF; set +a; cd $NEW && exec npx tsx "\$@"
EOF
chmod 755 /usr/local/bin/deploy-thesystem /usr/local/bin/thesystem-run
# the old settings file becomes a pointer to the new one; the old code folder is renamed so nothing uses it by mistake
if [ -f "$OLDENV" ] && [ ! -L "$OLDENV" ]; then mv "$OLDENV" /root/.thesystem.env.before-stage2; chmod 600 /root/.thesystem.env.before-stage2; ln -s "$ENVF" "$OLDENV"; fi
[ -d "$OLD" ] && mv "$OLD" /root/thesystem-server.old || true

echo; echo "---- Result ----"
echo "running as: $WHO"; curl -s http://127.0.0.1:8080/health; echo
echo "Now deploy with:  deploy-thesystem      Run tools with:  thesystem-run tools/<name>"
