#!/bin/bash
# Read-only: why broker connections failed, counted by reason, from the app log. Usage: bash connect-failures.sh [hours]
H="${1:-12}"
echo "== failure reasons, last ${H}h =="
journalctl -u thesystem --since "${H} hours ago" --no-pager | grep -E '"(type|failure_stage|reason|code)":' | sed -E 's/^.*tsx\[[0-9]+\]: *//' | sort | uniq -c | sort -rn | head -30
echo "== 502 count =="
journalctl -u thesystem --since "${H} hours ago" --no-pager | grep -c 'createFxSession\] HTTP 502'
