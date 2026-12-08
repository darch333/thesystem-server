#!/usr/bin/env bash
# Puts the DEMO broker account (login 1610132509) back into the broker-account tables. The final data copy replaced those tables with Base44's
# copy, which never had this demo account. Takes the two rows from the pre-import backup via a scratch database, inserts them (skips if already there),
# then drops the scratch database. Does not touch any other row. Usage: sudo bash /opt/thesystem/tools/restore-demo-account.sh [backup-file]
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run this as root."; exit 1; }
LOGIN=1610132509; ENVF=/etc/thesystem/env
DBURL="$(grep -m1 '^DATABASE_URL=' "$ENVF" | cut -d= -f2-)"; DBURL="${DBURL%\'}"; DBURL="${DBURL#\'}"; DBURL="${DBURL%\"}"; DBURL="${DBURL#\"}"
BK="${1:-$(ls -1t /var/backups/thesystem/thesystem-*.dump | tail -n +1 | while read f; do echo "$f"; done | sort | grep -E 'thesystem-20261208-1741' | head -1)}"
[ -n "$BK" ] && [ -f "$BK" ] || { echo "Pre-import backup not found. Pass the file name."; exit 1; }
echo "using backup: $BK"
sudo -u postgres psql -qAtc "DROP DATABASE IF EXISTS restore_tmp" -c "CREATE DATABASE restore_tmp"
sudo -u postgres pg_restore -d restore_tmp --no-owner -t e_m_t_access_request -t e_fx_account < "$BK" 2>&1 | tail -3 || true
for T in e_m_t_access_request e_fx_account; do
  sudo -u postgres psql -d restore_tmp -Atc "select format('insert into $T select * from jsonb_populate_record(null::$T, %L::jsonb) on conflict (id) do nothing;', to_jsonb(t)) from $T t where t.data->>'mt5_login'='$LOGIN'" > /tmp/demo-$T.sql
  echo "$T: $(wc -l < /tmp/demo-$T.sql) row(s) found for the demo account in the backup"
  psql "$DBURL" -q -f /tmp/demo-$T.sql; rm -f /tmp/demo-$T.sql
done
sudo -u postgres psql -qAtc "DROP DATABASE restore_tmp"
for T in e_m_t_access_request e_fx_account; do echo "$T now has: $(psql "$DBURL" -Atc "select count(*) from $T where data->>'mt5_login'='$LOGIN'") row(s) for the demo account"; done
