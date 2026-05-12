#!/usr/bin/env bash
# Prepare a target device for monitoring by installing the minimum toolset
# that the backend SSH commands depend on. Run this ONCE on each device.
#
# Usage:
#   scp scripts/device-prep.sh user@vpn-ip:/tmp/
#   ssh user@vpn-ip 'sudo bash /tmp/device-prep.sh'
#
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
  echo "must run as root (use sudo)"; exit 1
fi

. /etc/os-release || { echo "cannot detect distro"; exit 1; }

install_debian() {
  apt-get update -y
  apt-get install -y --no-install-recommends \
    procps util-linux coreutils \
    iproute2 net-tools \
    nethogs \
    docker.io \
    systemd \
    cron
}

install_rhel() {
  dnf install -y \
    procps-ng util-linux coreutils \
    iproute net-tools \
    nethogs \
    docker \
    systemd \
    cronie
}

case "${ID_LIKE:-$ID}" in
  *debian*|debian|ubuntu) install_debian ;;
  *rhel*|rhel|centos|fedora|rocky|almalinux) install_rhel ;;
  *) echo "unsupported distro: $ID"; exit 1 ;;
esac

# Allow the monitoring user to run nethogs without a password (capability-based
# approach — much safer than granting full sudo).
NETHOGS_BIN="$(command -v nethogs || true)"
if [[ -n "$NETHOGS_BIN" ]]; then
  setcap cap_net_admin,cap_net_raw+ep "$NETHOGS_BIN" || true
fi

# Sanity check
echo
echo "== prep complete =="
for cmd in top nproc df ip pgrep nethogs docker crontab systemctl; do
  printf '%-10s -> %s\n' "$cmd" "$(command -v $cmd || echo 'MISSING')"
done
