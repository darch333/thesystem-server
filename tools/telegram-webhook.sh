#!/usr/bin/env bash
# Looks at, moves, or restores the Telegram bot's webhook. Never prints the bot token or the webhook secret.
#   info      shows where the bot sends channel posts now (safe, read-only)
#   switch    saves the CURRENT address to a backup file, then points the bot at this server  (takes the signal feed away from Base44!)
#   restore   points the bot back at the address saved by "switch"
# Usage: bash /opt/thesystem/tools/telegram-webhook.sh info|switch|restore
set -euo pipefail
ENVF=/etc/thesystem/env; BK=/etc/thesystem/telegram-webhook.backup
get() { (sudo cat "$ENVF" 2>/dev/null || cat "$ENVF") | sed -n "s/^$1='\(.*\)'$/\1/p" | head -1; }
TOK="$(get TELEGRAM_BOT_TOKEN)"; SEC="$(get TELEGRAM_WEBHOOK_SECRET)"; HOST="$(get PUBLIC_HOST)"; APP="$(get APP_ID)"; APP="${APP:-6a74f2003f7b0b8c2e11b5c5}"
[ -n "$TOK" ] || { echo "No TELEGRAM_BOT_TOKEN set."; exit 1; }
api() { curl -sS --max-time 20 "https://api.telegram.org/bot$TOK/$1" "${@:2}"; }
info() { api getWebhookInfo | python3 -c 'import sys,json; r=json.load(sys.stdin).get("result",{}); print("address now:", r.get("url") or "(none)"); print("waiting updates:", r.get("pending_update_count")); print("last error:", r.get("last_error_message") or "none")'; }
case "${1:-}" in
  info) info ;;
  who) api getMe | python3 -c 'import sys,json; r=json.load(sys.stdin).get("result",{}); print("bot name:", r.get("first_name")); print("bot username: @"+str(r.get("username"))); print("add this bot as an ADMIN of the Telegram channel whose signals you want")'; info ;;
  switch)
    NEW="https://$HOST/api/apps/$APP/functions/telegramWebhook"
    CUR="$(api getWebhookInfo | python3 -c 'import sys,json; print(json.load(sys.stdin).get("result",{}).get("url",""))')"
    if [ "$CUR" = "$NEW" ]; then echo "Already pointing here."; exit 0; fi
    [ -n "$SEC" ] || { echo "No TELEGRAM_WEBHOOK_SECRET set."; exit 1; }
    case "$CUR" in *"$HOST"*) echo "Old address already saved, keeping it.";; *) [ -n "$CUR" ] && { printf "%s" "$CUR" | sudo tee "$BK" >/dev/null; echo "Saved the old address for rollback."; };; esac
    api setWebhook --data-urlencode "url=$NEW" --data-urlencode "secret_token=$SEC" | python3 -c 'import sys,json; r=json.load(sys.stdin); print("switched" if r.get("ok") else "FAILED: "+str(r.get("description")))'
    info ;;
  restore)
    [ -s "$BK" ] || { echo "No backup address saved, nothing to restore."; exit 1; }
    OLD="$(sudo cat "$BK")"
    echo "Restoring the old address with the same webhook secret (it was copied from Base44)."
    api setWebhook --data-urlencode "url=$OLD" --data-urlencode "secret_token=$SEC" | python3 -c 'import sys,json; r=json.load(sys.stdin); print("restored" if r.get("ok") else "FAILED: "+str(r.get("description")))'
    info ;;
  *) echo "usage: telegram-webhook.sh info|who|switch|restore"; exit 2 ;;
esac
