#!/usr/bin/env bash
# Adds rows from extra Base44 CSV exports (tables not covered by the final import). Never replaces or deletes: rows already present are skipped.
# Usage: sudo bash /opt/thesystem/tools/import-more.sh /path/to/folder
set -uo pipefail
DIR="${1:?usage: import-more.sh <folder with *_export.csv>}"; cd /opt/thesystem || exit 1
bash tools/backup.sh run >/dev/null 2>&1 && echo "backup ok" || { echo "BACKUP FAILED - stopping"; exit 1; }
FAIL=0
for f in "$DIR"/*_export.csv; do
  E="$(basename "$f" _export.csv)"
  CSVROWS="$(python3 -c 'import csv,sys; csv.field_size_limit(10**9); print(sum(1 for _ in csv.DictReader(open(sys.argv[1],newline="",encoding="utf-8-sig"))))' "$f")"
  OUT="$(thesystem-run tools/import-csv.mts "$E" "$f" 2>&1 | tail -1)"
  case "$OUT" in *"table now holds $CSVROWS") echo "  OK     $E: $CSVROWS rows";; *) echo "  CHECK  $E: file has $CSVROWS rows -> $OUT"; FAIL=$((FAIL+1));; esac
done
[ "$FAIL" = 0 ] && echo "ALL COUNTS MATCH" || echo "$FAIL tables need a look (lines marked CHECK)"
