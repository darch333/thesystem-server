#!/usr/bin/env bash
# Read-only: lists likely leftover export/import files and says whether the server wants a reboot. Deletes nothing.
# Usage: bash /opt/thesystem/tools/housekeeping-check.sh
echo "== reboot needed? =="; [ -f /var/run/reboot-required ] && { echo "YES"; cat /var/run/reboot-required.pkgs 2>/dev/null | head -5; } || echo "no"
echo; echo "== leftover data files (csv/json/zip/sql/tgz over 100 KB, outside the app and system folders) =="
sudo find /root /home /tmp /var/tmp /opt /srv -xdev -type f \( -iname '*.csv' -o -iname '*.zip' -o -iname '*.sql' -o -iname '*.tgz' -o -iname '*.tar.gz' -o -iname '*export*.json' \) -size +100k \
  -not -path '*/node_modules/*' -not -path '/opt/thesystem/app/*' -not -path '/opt/thesystem/web/*' -not -path '/opt/thesystem/releases/*' -not -path '*/.cache/*' \
  -printf '%s\t%TY-%Tm-%Td\t%p\n' 2>/dev/null | sort -rn | head -40 | awk -F'\t' '{printf "%8.1f MB  %s  %s\n", $1/1048576, $2, $3}'
echo; echo "== backups folder (for reference, keep) =="; sudo ls -la /var/backups/thesystem 2>/dev/null | tail -5
