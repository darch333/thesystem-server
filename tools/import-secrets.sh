#!/usr/bin/env bash
# Puts several secrets into the app's settings file from ONE paste (lines like NAME=value), nothing shown on screen.
# Usage:  ssh -t thesystem /opt/thesystem/tools/import-secrets.sh      then paste the block and press Enter twice (or type END, or Ctrl+D).
# Only the names the app actually uses are accepted. Prints names and lengths, never values.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run this as root."; exit 1; }
ENVF="${ENVF:-/etc/thesystem/env}"
ALLOWED=" FXRELAYER_API_KEY MT_ACCESS_ENC_KEY PROXY_HOST PROXY_PORT PROXY_USERNAME PROXY_PASSWORD PROXYPOOL2 TELEGRAM_BOT_TOKEN TELEGRAM_WEBHOOK_SECRET STEEL_API_KEY AUTOCOPIER_MT5_LOGIN AUTOCOPIER_MT5_PASSWORD AUTOCOPIER_MT5_SERVER "
echo "Paste the block now (nothing will show), then press Enter twice."
[ -t 0 ] && stty -echo
INPUT=""; seen=0
while IFS= read -r l || [ -n "$l" ]; do
  l="${l%$'\r'}"
  if [ -z "${l// }" ]; then if [ "$seen" = 1 ]; then break; else continue; fi; fi   # a blank line after the block ends it
  [ "${l^^}" = "END" ] && break
  INPUT+="$l"$'\n'; seen=1
done
[ -t 0 ] && stty echo; echo
cp "$ENVF" "$ENVF.backup-before-secrets"; chmod 600 "$ENVF.backup-before-secrets"
saved=0; skipped=0
while IFS= read -r line || [ -n "$line" ]; do
  line="${line%$'\r'}"; [ -z "${line// }" ] && continue
  name="${line%%=*}"; val="${line#*=}"; name="${name// /}"
  if [ "$name" = "$line" ]; then echo "  skipped a line with no '=' sign"; skipped=$((skipped+1)); continue; fi
  if [[ "$ALLOWED" != *" $name "* ]]; then echo "  skipped $name (not a secret this app uses)"; skipped=$((skipped+1)); continue; fi
  val="${val#"${val%%[![:space:]]*}"}"; val="${val%"${val##*[![:space:]]}"}"          # trim
  if [[ "$val" == \"*\" || "$val" == \'*\' ]]; then val="${val:1:${#val}-2}"; fi       # drop wrapping quotes
  if [ -z "$val" ]; then echo "  skipped $name (empty)"; skipped=$((skipped+1)); continue; fi
  case "$val" in *\'*) echo "  skipped $name (contains a quote mark, cannot store safely)"; skipped=$((skipped+1)); continue;; esac
  sed -i "/^${name}=/d" "$ENVF"; printf "%s='%s'\n" "$name" "$val" >> "$ENVF"
  echo "  saved $name (${#val} characters)"; saved=$((saved+1))
done <<< "$INPUT"
chown root:thesystem "$ENVF" 2>/dev/null || true; chmod 640 "$ENVF"
echo; echo "Saved $saved, skipped $skipped. Restart the app to use them:  systemctl restart thesystem"
echo "Also clear your Mac Terminal's screen and clipboard now (Cmd+K, then copy any ordinary text)."
