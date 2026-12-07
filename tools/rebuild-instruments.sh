#!/usr/bin/env bash
# Rebuilds the instrument list on this server from the broker (the same two jobs Base44 ran on a schedule):
#   1. fxSymbols          - the broker's full symbol list (about 1,269) into BrokerSymbol
#   2. symbolAvailability - which of them really serve candles (ChartAvailability), in batches until the pass is done
# Reads only. Works through the allowed demo account's session. Run as root, from anywhere.  Usage: rebuild-instruments.sh <admin-email>
set -u
EMAIL="${1:?usage: rebuild-instruments.sh <admin-member-email>}"; cd /opt/thesystem
RUN="thesystem-run tools/call-fn.mts $EMAIL"
echo "$(date -u +%T) fxSymbols: $($RUN fxSymbols 2>&1 | tr -d '\n' | cut -c1-500)"
fails=0
for i in $(seq 1 600); do
  out=$($RUN symbolAvailability max_calls=250 2>&1 | head -c 1200 | tr -d '\n')
  echo "$(date -u +%T) run $i: $(echo "$out" | cut -c1-420)"
  echo "$out" | grep -q '"phase":"done"' && { echo "FINISHED"; exit 0; }
  if echo "$out" | grep -q 'No live FXRelayer session'; then   # the demo session timed out: reopen it (fxSymbols does) and carry on
    reopen=$((${reopen:-0}+1)); [ "$reopen" -ge 6 ] && { echo "STOPPED: could not reopen a session 6 times - tell Claude"; exit 1; }
    echo "$(date -u +%T) reopening session: $($RUN fxSymbols 2>&1 | tr -d '\n' | cut -c1-300)"; sleep 3; continue
  fi
  reopen=0
  if echo "$out" | grep -q '"skipped":"engine_reserve"'; then sleep 20; continue; fi   # throttled: wait for the next minute, not a failure
  if echo "$out" | grep -q -E 'HTTP [45]|"ok":false|"error"'; then fails=$((fails+1)); else fails=0; fi
  [ "$fails" -ge 5 ] && { echo "STOPPED: 5 failed runs in a row"; exit 1; }
  sleep 5
done
echo "STOPPED: run limit reached (run it again to continue)"
