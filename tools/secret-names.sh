#!/usr/bin/env bash
# Lists which settings exist in the app's settings file and how long each value is. Never prints a value.
# Usage:  bash /opt/thesystem/tools/secret-names.sh [WORD]     (WORD filters names, e.g. TELEGRAM)
set -euo pipefail
ENVF=/etc/thesystem/env; F="${1:-}"
while IFS= read -r l; do n="${l%%=*}"; v="${l#*=}"; v="${v#\'}"; v="${v%\'}"
  [[ "$l" == *=* && "$n" =~ ^[A-Z][A-Z0-9_]*$ ]] || continue
  [[ -z "$F" || "$n" == *"$F"* ]] && echo "$n  (${#v} characters)"
done < <(sudo cat "$ENVF" 2>/dev/null || cat "$ENVF")
