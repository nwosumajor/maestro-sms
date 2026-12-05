#!/usr/bin/env bash
# =============================================================================
# bootstrap.sh — turn a fresh Ubuntu 24.04 server into a MAESTRO-SMS host
# =============================================================================
# Run ONCE, as root, on a brand-new server, AFTER you can log in with an SSH key.
# Idempotent: running it again changes nothing that is already right.
#
#   curl … (no — copy the repository first; see the runbook) then:
#   sudo ADMIN_SSH_KEY="ssh-ed25519 AAAA… you@laptop" ./bootstrap.sh
#
# What it does, in order:
#   1. creates the `maestro` operator account (sudo, docker) with your SSH key
#   2. locks SSH down: keys only, no root login, no passwords
#   3. firewall: deny everything inbound except SSH. Web traffic arrives through
#      the Cloudflare Tunnel, which connects OUTWARD — no web port is opened.
#   4. fail2ban on SSH; automatic security updates
#   5. a swap file (a memory spike becomes slow, not an out-of-memory kill)
#   6. Docker Engine + Compose plugin from Docker's own repository
#   7. age (backup encryption), the directories, and the `sms` command
#   8. the systemd timers, installed but NOT started (the first deploy starts
#      them): backups hourly, uploaded files copied nightly, the drill weekly
#   9. UTC clock (the application decides each SCHOOL's local day itself)
# It does NOT create the settings file or start anything — that is the runbook's
# next step, done deliberately by a person.
# =============================================================================
set -euo pipefail
[ "$(id -u)" = "0" ] || { echo "run as root (sudo)"; exit 1; }
. /etc/os-release
[ "${ID:-}" = "ubuntu" ] || { echo "this script is written for Ubuntu (found ${ID:-unknown})"; exit 1; }

ROOT="${MAESTRO_ROOT:-/opt/maestro}"
OPERATOR="${MAESTRO_OPERATOR:-maestro}"
SWAP_GB="${SWAP_GB:-4}"
SSH_PORT="${SSH_PORT:-22}"
step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }

[ -d "$ROOT/infrastructure" ] || { echo "expected the repository at $ROOT (see the runbook, 'Getting the code onto the server')"; exit 1; }

step "1. operator account '$OPERATOR'"
id "$OPERATOR" >/dev/null 2>&1 || adduser --disabled-password --gecos "MAESTRO operator" "$OPERATOR"
usermod -aG sudo "$OPERATOR"
install -d -m 700 -o "$OPERATOR" -g "$OPERATOR" "/home/$OPERATOR/.ssh"
if [ -n "${ADMIN_SSH_KEY:-}" ]; then
  grep -qxF "$ADMIN_SSH_KEY" "/home/$OPERATOR/.ssh/authorized_keys" 2>/dev/null || echo "$ADMIN_SSH_KEY" >> "/home/$OPERATOR/.ssh/authorized_keys"
fi
chown "$OPERATOR:$OPERATOR" "/home/$OPERATOR/.ssh/authorized_keys" 2>/dev/null || true
chmod 600 "/home/$OPERATOR/.ssh/authorized_keys" 2>/dev/null || true
if [ ! -s "/home/$OPERATOR/.ssh/authorized_keys" ]; then
  echo "No SSH key for $OPERATOR. Re-run with ADMIN_SSH_KEY=\"ssh-ed25519 …\" — refusing to lock SSH down with no way back in."
  exit 1
fi
# Sudo without a password for the operator: they have no password to type
# (key-only login), and an account with no password must not be sudo-able by
# anyone who can set one. The key is the credential.
echo "$OPERATOR ALL=(ALL) NOPASSWD:ALL" > "/etc/sudoers.d/90-$OPERATOR"; chmod 440 "/etc/sudoers.d/90-$OPERATOR"

step "2. SSH: keys only, no root, no passwords"
cat > /etc/ssh/sshd_config.d/90-maestro.conf <<CONF
Port $SSH_PORT
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
MaxAuthTries 3
AllowUsers $OPERATOR
CONF
sshd -t
systemctl reload ssh || systemctl reload sshd

step "3. firewall: SSH in, nothing else"
apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ufw fail2ban unattended-upgrades ca-certificates curl gnupg age jq >/dev/null
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw allow "$SSH_PORT/tcp" comment ssh >/dev/null
ufw --force enable >/dev/null
ufw status verbose | sed 's/^/   /'

step "4. fail2ban + automatic security updates"
cat > /etc/fail2ban/jail.d/maestro.conf <<CONF
[sshd]
enabled = true
port = $SSH_PORT
maxretry = 5
bantime = 1h
CONF
systemctl enable --now fail2ban >/dev/null
echo 'APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";' > /etc/apt/apt.conf.d/20auto-upgrades
# Security updates install themselves; a REBOOT does not — the runbook's monthly
# routine checks /var/run/reboot-required and reboots in a quiet hour.

step "5. swap (${SWAP_GB} GB)"
if ! swapon --show | grep -q /swapfile; then
  fallocate -l "${SWAP_GB}G" /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
sysctl -q -w vm.swappiness=10; echo 'vm.swappiness=10' > /etc/sysctl.d/90-maestro.conf

step "6. Docker Engine + Compose"
if ! command -v docker >/dev/null; then
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${VERSION_CODENAME} stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin >/dev/null
fi
usermod -aG docker "$OPERATOR"
# Docker's own log rotation, as a backstop to the per-service limits.
[ -f /etc/docker/daemon.json ] || echo '{"log-driver":"json-file","log-opts":{"max-size":"20m","max-file":"5"},"live-restore":true}' > /etc/docker/daemon.json
systemctl enable --now docker >/dev/null
systemctl restart docker
docker compose version

step "7. directories and the sms command"
install -d -m 750 -o "$OPERATOR" -g "$OPERATOR" /var/lib/maestro
install -d -m 700 -o "$OPERATOR" -g "$OPERATOR" /var/backups/maestro
chown -R "$OPERATOR:$OPERATOR" "$ROOT"
ln -sf "$ROOT/infrastructure/server/sms" /usr/local/bin/sms

step "8. timers"
for u in "$ROOT"/infrastructure/server/systemd/*.service "$ROOT"/infrastructure/server/systemd/*.timer; do
  sed -e "s#@ROOT@#$ROOT#g" -e "s#@OPERATOR@#$OPERATOR#g" "$u" > "/etc/systemd/system/$(basename "$u")"
done
systemctl daemon-reload
# INSTALLED, not enabled: an enabled timer starts at the next boot, and one
# firing before there is a database fails, and pages you, for nothing. The
# runbook's first deploy (§9.4) enables and starts them, once, by hand.
# (Before this, bootstrap enabled them — a reboot before the first deploy
# started them anyway.)

step "9. clock"
timedatectl set-timezone UTC

printf '\n\033[32mServer prepared.\033[0m Next: the runbook, "Settings" — as %s, not root.\n' "$OPERATOR"
