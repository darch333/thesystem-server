#!/usr/bin/env bash
# Puts one secret into the app's settings file by typing it here. Never shown, never in chat, never on the command line.
# Usage:  set-secret.sh NAME            (then type the value and press Enter)
#         set-secret.sh NAME --random   (makes a new random value itself: for secrets that are just "any long random string")
# Restart the app afterwards: systemctl restart thesystem
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run this as root."; exit 1; }
NAME="${1:?usage: set-secret.sh NAME}"; ENVF=/etc/thesystem/env
[[ "$NAME" =~ ^[A-Z][A-Z0-9_]*$ ]] || { echo "NAME must be CAPITALS_AND_UNDERSCORES"; exit 1; }
if [ "${2:-}" = "--random" ]; then
  grep -q "^${NAME}=" "$ENVF" && { echo "$NAME already has a value. Nothing changed. (Remove it first if you really want a new one.)"; exit 1; }
  V="$(openssl rand -hex 24)"
else
  read -r -s -p "Value for $NAME (nothing shows as you type): " V; echo
fi
[ -n "$V" ] || { echo "Empty, nothing changed."; exit 1; }
case "$V" in *\'*|*$'\n'*) echo "That value contains a quote or a line break, which this tool cannot store safely. Nothing changed."; exit 1;; esac
sed -i "/^${NAME}=/d" "$ENVF"; printf "%s='%s'\n" "$NAME" "$V" >> "$ENVF"; chown root:thesystem "$ENVF"; chmod 640 "$ENVF"
echo "Saved $NAME (${#V} characters). Restart with:  systemctl restart thesystem"
