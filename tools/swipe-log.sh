#!/usr/bin/env bash
# Read-only: the swipe / order / session lines of the last N minutes (default 15), collapsed. Usage: sudo bash /opt/thesystem/tools/swipe-log.sh [minutes]
M="${1:-15}"
echo "== now $(date -u +%T) UTC =="
journalctl -u thesystem --since "$M min ago" --no-pager | grep -E '\[swipe\]|submitFxRelayerOrder|\[createFxSession\]|\[ensureSession\]|renew|\[gate\]|sessionKeeper|\[fn\] (submit|getFxRelayer|closeFx|setPosition|setTarget|setBreak)' | sed -E 's/^(Dec [0-9]+ [0-9:]+) [^ ]+ tsx\[[0-9]+\]: /\1 /' | cut -c1-260 | tail -40
