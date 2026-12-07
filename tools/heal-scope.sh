#!/usr/bin/env bash
# One-time catch-up for every chart instrument: fills the holes in the stored candles from the broker (reads the broker, writes only
# this server's own database), then tops up the newest bars. Safe to run again. Progress goes to /root/heal-scope.log.
# Usage: heal-scope.sh <admin-email>
set -u
EMAIL="${1:?usage: heal-scope.sh <admin-member-email>}"; cd /opt/thesystem
RUN="thesystem-run tools/call-fn.mts $EMAIL"
SYMS="EURUSD GBPUSD USDJPY USDCHF USDCAD AUDUSD NZDUSD EURGBP EURJPY EURCHF EURCAD EURAUD EURNZD GBPJPY GBPCHF GBPCAD GBPAUD GBPNZD CHFJPY CADJPY CADCHF AUDJPY AUDCHF AUDCAD AUDNZD NZDJPY NZDCHF NZDCAD XAUUSD XAGUSD XPTUSD XPDUSD US30 NAS100 SPX500 GER40 UK100 JP225 USOIL UKOIL BTCUSD ETHUSD"
n=0; total=$(echo $SYMS | wc -w)
for s in $SYMS; do
  n=$((n+1))
  out=$($RUN gapHealTop symbols=$s timeframes=M1,M5,M15,H1 series_per_run=4 max_gaps=6 2>&1 | head -c 700 | tr -d '\n')
  echo "$(date -u +%T) [$n/$total] $s heal: $(echo "$out" | cut -c1-260)"
  out=$($RUN barsBackfill tail=true series_per_run=7 max_pages=3 symbols=$s 2>&1 | head -c 400 | tr -d '\n')
  echo "$(date -u +%T) [$n/$total] $s tail: $(echo "$out" | cut -c1-160)"
done
echo "FINISHED"
