#!/usr/bin/env bash
# Maintenance wall.  Usage: sudo bash /opt/thesystem/tools/maintenance.sh on|off|status
# While ON, every visitor sees a "We'll be back soon" page. No restart is needed (takes effect within 2 seconds).
# Telegram and Stripe webhooks keep working so no signals or payments are lost; scheduled jobs and the engine are NOT stopped.
set -euo pipefail
F=/etc/thesystem/MAINTENANCE
case "${1:-status}" in
  on)  KEY=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'); umask 077; printf '%s\n' "$KEY" > "$F"; chmod 644 "$F"
       echo "Maintenance wall is ON for everyone."; echo "Your private way in (opens the real app on this phone/browser for 12 hours):"; echo "https://thesystemplatform.com/?bypass=$KEY";;
  off) rm -f "$F"; echo "Maintenance wall is OFF. The system is open again.";;
  status) if [ -f "$F" ]; then echo "Maintenance wall is ON"; else echo "Maintenance wall is OFF"; fi;;
  *) echo "Use: on | off | status"; exit 1;;
esac
