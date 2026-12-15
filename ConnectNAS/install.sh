#!/bin/bash
# Run on the Pi with the Node account and optionally its systemd service.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
fail() { echo "$*" >&2; exit 1; }
[[ $(uname -s) == Linux && $EUID == 0 ]] || fail "Run with sudo on the Linux Node host."
account=${1:-}
unit=${2:-}
[[ $# -le 2 && $account =~ ^[a-z_][a-z0-9_-]*$ ]] ||
  fail "Usage: sudo bash ConnectNAS/install.sh NODE_USER [NAME.service]"
uid=$(id -u "$account")
[[ $uid != 0 ]] || fail "Node must run as a non-root user."
command -v mount.cifs >/dev/null || fail "Install cifs-utils first."
source_file="$(dirname "$0")/connect_nas.py"
helper=/usr/local/sbin/mrtof-connect-nas
rule=/etc/sudoers.d/mrtof-connect-nas
tmp=$(mktemp -d)
trap 'rm -f "$tmp/rule" "$tmp/env" "$tmp/helper"; rmdir "$tmp"' EXIT
install -m 0755 "$source_file" "$tmp/helper"
/usr/bin/python3 -I "$tmp/helper" --help >/dev/null
printf '%s ALL=(root) NOPASSWD: %s --web\n' "$account" "$helper" > "$tmp/rule"
chmod 0440 "$tmp/rule"
visudo -cf "$tmp/rule"
visudo -c >/dev/null
check_target() {
  [[ ! -L $2 ]] && { [[ ! -e $2 ]] || cmp -s "$1" "$2"; } ||
    fail "Existing $2 differs or is a symlink. Inspect it before installing."
}
check_target "$tmp/rule" "$rule"
if [[ -n $unit ]]; then
  [[ $unit =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*\.service$ ]] || fail "Expected a systemd service name."
  [[ $(systemctl show -p User --value "$unit") == "$account" ]] ||
    fail "Service User does not match $account."
  [[ $(systemctl show -p NoNewPrivileges --value "$unit") == no ]] ||
    fail "Service blocks sudo. Use interactive NAS setup."
  dropin=/etc/systemd/system/$unit.d/90-mrtof-nas.conf
  printf '[Service]\nEnvironment=MRTOF_NAS_ADMIN_PORT=8082\n' > "$tmp/env"
  check_target "$tmp/env" "$dropin"
fi
install -o root -g root -m 0755 "$tmp/helper" "$helper"
install -o root -g root -m 0440 "$tmp/rule" "$rule"
visudo -c >/dev/null
sudo -l -U "$account" "$helper" --web >/dev/null
if [[ -n $unit ]]; then
  install -D -o root -g root -m 0644 "$tmp/env" "$dropin"
  systemctl daemon-reload
  echo "When acquisition is idle, run sudo systemctl restart $unit"
else
  echo "Start Node with MRTOF_NAS_ADMIN_PORT=8082 in its environment."
fi
