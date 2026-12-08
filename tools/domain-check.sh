#!/usr/bin/env bash
# Read-only: the web server config, and where a domain points now (with how long the answer is cached).
# Usage: sudo bash /opt/thesystem/tools/domain-check.sh [domain]     default thesystemplatform.com
D="${1:-thesystemplatform.com}"
echo "== web server config =="; cat /etc/caddy/Caddyfile
echo; echo "== $D points to (A records, cached seconds) =="; dig +noall +answer A "$D" @1.1.1.1
echo "== www.$D =="; dig +noall +answer www."$D" @1.1.1.1
echo "== nameservers =="; dig +short NS "$D" @1.1.1.1
echo "== this server's address =="; curl -s --max-time 8 https://api.ipify.org; echo
