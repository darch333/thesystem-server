#!/usr/bin/env bash
# The final data load. Takes a backup first, then replaces member and business data from a folder of Base44 CSV exports,
# leaves prices, candles and caches alone, compares counts, and forces the trading-engine switch OFF at the end.
# Usage: sudo bash /opt/thesystem/tools/final-import.sh /root/final-export
set -uo pipefail
DIR="${1:?usage: final-import.sh <folder with *_export.csv>}"
KEEP=" MarketCandle MarketCandleBackup QuoteCache ChartAvailability BrokerSymbol FxHistoryCache FxOpenLock RuntimeCache LoungeCache NewsCache PnlCache RelayStreamStatus QuoteSourceStat EnginePassLog InstrumentState GapHeal SymbolDataIssue "
cd /opt/thesystem || exit 1
echo "== 1. backup first =="; bash tools/backup.sh run || { echo "BACKUP FAILED - stopping"; exit 1; }
echo "== 2. replacing data =="; FAIL=0
for f in "$DIR"/*_export.csv; do
  [ -e "$f" ] || { echo "no *_export.csv files in $DIR"; exit 1; }
  E="$(basename "$f" _export.csv)"
  case "$KEEP" in *" $E "*) echo "  skip   $E (prices/caches stay as they are)"; continue;; esac
  CSVROWS="$(python3 -c 'import csv,sys; csv.field_size_limit(10**9); print(sum(1 for _ in csv.DictReader(open(sys.argv[1],newline="",encoding="utf-8-sig"))))' "$f")"
  OUT="$(thesystem-run tools/import-csv.mts "$E" "$f" --replace 2>&1 | tail -1)"
  case "$OUT" in *"table now holds $CSVROWS") echo "  OK     $E: $CSVROWS rows";; *) echo "  CHECK  $E: file has $CSVROWS rows -> $OUT"; FAIL=$((FAIL+1));; esac
done
echo "== 2b. members who joined since the last copy =="
if [ -f "$DIR/users.csv" ]; then thesystem-run tools/import-new-users.mts "$DIR/users.csv" "$DIR" || FAIL=$((FAIL+1)); else echo "  CHECK  no users.csv in $DIR"; FAIL=$((FAIL+1)); fi
echo "== 3. engine switch =="; thesystem-run tools/set-engine.mts off
echo; [ "$FAIL" = 0 ] && echo "ALL COUNTS MATCH" || echo "$FAIL entities need a look (lines marked CHECK)"
