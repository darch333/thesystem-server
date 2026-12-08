#!/usr/bin/env bash
# Database backups.   Usage: sudo bash /opt/thesystem/tools/backup.sh status | run | install
#   status   read-only: disk space, database size, existing backups, whether the nightly timer exists
#   run      makes one backup now into /var/backups/thesystem (private to root), keeps the newest 7
#   install  sets up a nightly run at 03:30 server time (systemd timer), then runs one backup now
set -euo pipefail
DIR=/var/backups/thesystem; ENVF=/etc/thesystem/env; KEEP=7
dburl() { local v; v="$(grep -m1 '^DATABASE_URL=' "$ENVF" | cut -d= -f2-)"; v="${v%\'}"; v="${v#\'}"; v="${v%\"}"; v="${v#\"}"; [ -n "$v" ] || { echo "Cannot find DATABASE_URL in $ENVF" >&2; exit 1; }; printf '%s' "$v"; }
case "${1:-status}" in
  status)
    echo "== disk =="; df -h / | tail -1
    echo "== database size =="; psql "$(dburl)" -Atc "select pg_size_pretty(pg_database_size(current_database()))" 2>&1 | head -2 || true
    echo "== backups =="; ls -lh "$DIR" 2>/dev/null | tail -10 || true; [ -d "$DIR" ] || echo "(no backup folder yet)"
    echo "== nightly timer =="; systemctl list-timers --all 2>/dev/null | grep -i thesystem-backup || echo "none installed"
    ;;
  run)
    umask 077; mkdir -p "$DIR"; chmod 700 "$DIR"
    f="$DIR/thesystem-$(date -u +%Y%m%d-%H%M%S).dump"
    pg_dump "$(dburl)" -Fc -f "$f"
    pg_restore -l "$f" >/dev/null && echo "backup ok and readable: $f ($(du -h "$f" | cut -f1))"
    ls -1t "$DIR"/thesystem-*.dump | tail -n +$((KEEP+1)) | xargs -r rm -f
    ;;
  install)
    cat > /etc/systemd/system/thesystem-backup.service <<'U'
[Unit]
Description=The System nightly database backup
[Service]
Type=oneshot
ExecStart=/bin/bash /opt/thesystem/tools/backup.sh run
U
    cat > /etc/systemd/system/thesystem-backup.timer <<'U'
[Unit]
Description=The System nightly database backup
[Timer]
OnCalendar=*-*-* 03:30:00
Persistent=true
[Install]
WantedBy=timers.target
U
    systemctl daemon-reload; systemctl enable --now thesystem-backup.timer
    systemctl list-timers --all | grep -i thesystem-backup
    bash "$0" run
    ;;
  *) echo "usage: backup.sh status|run|install"; exit 2 ;;
esac
