#!/usr/bin/env bash
# Read-only: what the Telegram intake saw in the last N minutes (default 30): chat id, topic (thread) id, outcome, first words. Usage: sudo bash /opt/thesystem/tools/topic-log.sh [minutes]
M="${1:-30}"
echo "== now $(date -u +%T) UTC =="
journalctl -u thesystem --since "$M min ago" --no-pager | grep 'telegramWebhook.branch' | sed -E 's/^(Dec [0-9]+ [0-9:]+) [^ ]+ [^ ]+: telegramWebhook.branch /\1 /' | python3 -c '
import sys,json
for l in sys.stdin:
    t,_,j=l.partition("{")
    try: d=json.loads("{"+j)
    except Exception: continue
    print(t.strip(), "| chat", d.get("chat_id"), "| topic", d.get("message_thread_id"), "|", d.get("outcome"), d.get("reason"), "|", (d.get("text_preview") or "")[:50].replace("\n"," "))
' | tail -40
