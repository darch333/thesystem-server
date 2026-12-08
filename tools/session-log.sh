#!/usr/bin/env bash
# Read-only: broker-session log lines of the last N minutes (default 40), plus how many stored sessions exist. Usage: sudo bash session-log.sh [minutes]
M="${1:-40}"
echo "== now $(date -u +%T) UTC =="
journalctl -u thesystem --since "$M min ago" --no-pager | grep -i -E 'renew|ensure|re-open|reopen|session' | grep -v 'path=bars' | sed -E 's/^(Dec [0-9]+ [0-9:]+) [^ ]+ tsx\[[0-9]+\]: /\1 /' | cut -c1-230 | uniq -c | tail -30
