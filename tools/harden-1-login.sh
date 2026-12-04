#!/usr/bin/env bash
# Lockdown stage 1: key-only login, a firewall, and automatic banning of repeated guessers.
# Safe to run twice. It REFUSES to turn passwords off unless a login key is already on the server.
# Your current session stays open while it runs, so you cannot be thrown out by it.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run this as root."; exit 1; }

KEYS=/root/.ssh/authorized_keys
if ! grep -qE '^(ssh-ed25519|ecdsa-sha2-[a-z0-9]+|ssh-rsa|sk-ssh-ed25519@openssh.com) ' "$KEYS" 2>/dev/null; then
  echo "STOP: there is no login key on this server yet, so turning passwords off would lock you out."
  echo "Nothing was changed. Add your key first (the ssh-copy-id step), then run this again."; exit 1
fi
echo "Login keys on this server:"; ssh-keygen -lf "$KEYS" | sed 's/^/  /'

echo; echo "1/3  Turning password login off, keys only"
cat > /etc/ssh/sshd_config.d/00-thesystem-hardening.conf <<'EOF'
# Read before the cloud image's own file, so these win.
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
PubkeyAuthentication yes
MaxAuthTries 3
LoginGraceTime 30
X11Forwarding no
EOF
sshd -t                                   # refuses to continue if the settings are broken
systemctl reload ssh || systemctl restart ssh

echo "2/3  Firewall: only login (22) and the website (80, 443) are open"
export DEBIAN_FRONTEND=noninteractive
apt-get install -y -qq ufw fail2ban >/dev/null
ufw default deny incoming >/dev/null; ufw default allow outgoing >/dev/null
ufw allow 22/tcp >/dev/null; ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; ufw allow 443/udp >/dev/null
ufw --force enable >/dev/null

echo "3/3  Banning addresses that keep failing to log in"
cat > /etc/fail2ban/jail.d/thesystem.local <<'EOF'
[DEFAULT]
ignoreip = 127.0.0.1/8 ::1
[sshd]
enabled = true
backend = systemd
maxretry = 4
findtime = 10m
bantime = 1h
EOF
systemctl enable --now fail2ban >/dev/null 2>&1; systemctl restart fail2ban

echo; echo "---- Result ----"
sshd -T | grep -E '^(passwordauthentication|kbdinteractiveauthentication|permitrootlogin|pubkeyauthentication) '
ufw status | sed -n '1,12p'
fail2ban-client status sshd 2>/dev/null | sed -n '1,4p' || true
echo; echo "DONE. Now test from a NEW Mac Terminal window before closing this one."
