#!/bin/bash
# Read-only: FXRelayer's own 502 reason (logins, passwords and proxies are already masked in the log), and when the 502s happen. Usage: bash connect-502-detail.sh [hours]
H="${1:-48}"
echo "== exact 502 reasons, last ${H}h (count, then text) =="
journalctl -u thesystem --since "${H} hours ago" --no-pager | grep 'HTTP 502 body' | sed -E 's/^.*HTTP 502 body \(masked\): //' | cut -c1-420 | sort | uniq -c | sort -rn | head -12
echo
echo "== 502s per hour (newest last) =="
journalctl -u thesystem --since "${H} hours ago" --no-pager -o short-iso | grep 'createFxSession\] HTTP 502' | cut -c1-13 | uniq -c | tail -30
echo
echo "== connect attempts that ended in failure vs adopted/ok, last ${H}h =="
journalctl -u thesystem --since "${H} hours ago" --no-pager | grep -ciE 'broker session failed' 
