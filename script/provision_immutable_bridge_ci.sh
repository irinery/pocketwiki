#!/bin/sh
# A new private installation on a disposable hosted Mac. The launcher and
# the binary run unprivileged. Root only creates the installation from stdin.
set -eu
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH
umask 077

[ "$#" = 0 ] && [ "${GITHUB_ACTIONS:-}" = true ] &&
  [ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] && [ "${RUNNER_OS:-}" = macOS ] &&
  [ "${GITHUB_REPOSITORY:-}" = irinery/pocketwiki ] &&
  [ "$(uname -s)" = Darwin ] && [ "$(id -u)" != 0 ] || exit 2
gid=$(id -g)
dir=$(sudo -n /usr/bin/mktemp -d /private/var/nh-bridge.XXXXXXXX)
case "$dir" in /private/var/nh-bridge.????????) ;; *) exit 2 ;; esac
binary=$dir/middleware
# The parent stays root-only while tee has a writable descriptor. Never
# accept a source or destination pathname from the caller. The Kernel checks
# the pinned digest and revision on the installed object before bootstrap.
head -c 33554433 | sudo -n /usr/bin/tee "$binary" >/dev/null
size=$(sudo -n /usr/bin/stat -f '%z' "$binary")
[ "$size" -gt 0 ] && [ "$size" -le 33554432 ] || exit 2
sudo -n /usr/bin/chgrp "$gid" "$dir" "$binary"
sudo -n /bin/chmod 0550 "$binary"
# Extended ACLs on either new object would invalidate the mode-only policy.
for object in "$dir" "$binary"; do
  listing=$(sudo -n /bin/ls -lde "$object")
  case "$listing" in *'
'*|??????????+*) exit 2 ;; esac
done
sudo -n /bin/chmod 0550 "$dir"
printf '%s\n' "$binary"
