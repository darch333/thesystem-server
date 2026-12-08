#!/usr/bin/env bash
# Read-only: the price-stream related log lines (board session, relay, gate) over the last N minutes (default 90), oldest first, repeats collapsed.
# Usage: sudo bash /opt/thesystem/tools/stream-log.sh [minutes]
M="${1:-90}"
journalctl -u thesystem --since "$M min ago" --no-pager | grep -i -E 'boardSession|relayStream|\[relay|\[stream|quoteCache|gate\]|workflows\] started|Started thesystem|Stopping thesystem|run (ok|failed)' \
  | sed -E 's/^(Dec [0-9]+ [0-9:]+) [^ ]+ tsx\[[0-9]+\]: /\1 /' | cut -c1-210 | uniq | tail -70
