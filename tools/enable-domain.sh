#!/usr/bin/env bash
# Run AFTER the domain's DNS has been pointed at this server. Adds the domain to the web server, gets its certificate,
# sets the site's own address, and checks it answers. Keeps new.thesystemplatform.com working. Backs up the old config.
# Usage: sudo bash /opt/thesystem/tools/enable-domain.sh thesystemplatform.com
set -euo pipefail
D="${1:?usage: enable-domain.sh <domain>}"; C=/etc/caddy/Caddyfile
cp "$C" "$C.bak-$(date +%s)"
grep -q "^$D " "$C" || cat >> "$C" <<EOF

$D {
  reverse_proxy 127.0.0.1:8080
}

www.$D {
  redir https://$D{uri} permanent
}
EOF
caddy validate --config "$C" --adapter caddyfile >/dev/null && echo "web config valid" || { echo "INVALID - restoring"; cp "$(ls -1t $C.bak-* | head -1)" "$C"; exit 1; }
systemctl reload caddy; echo "web server reloaded; waiting for the certificate (up to 2 minutes)..."
for i in $(seq 1 24); do
  if curl -s -o /dev/null --max-time 8 --resolve "$D:443:127.0.0.1" "https://$D/health" 2>/dev/null; then echo "certificate OK for $D"; break; fi; sleep 5
  [ "$i" = 24 ] && { echo "NO CERTIFICATE YET - is the DNS record changed? Check: dig +short $D @1.1.1.1"; exit 1; }
done
bash /opt/thesystem/tools/set-setting.sh PUBLIC_HOST "$D"
echo "done: the site now answers as https://$D"
