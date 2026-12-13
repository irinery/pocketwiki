#!/bin/sh
# Read-only project namespaces on a fresh, disposable GitHub-hosted Mac.
# Only OS utilities run as root. Workers, test binaries and compilation stay
# under the unprivileged runner UID. No existing project directory is used.
set -eu
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH
umask 077

# Single-session mode accepts only synthetic bytes from the test host over
# stdin. No caller-selected path or session contents are ever passed in argv.
if [ "$#" -ne 0 ]; then
  [ "$#" -eq 4 ] && [ "$1" = --captured-session ] || exit 2
  for uuid in "$2" "$3" "$4"; do
    case "$uuid" in *[!a-f0-9-]*) exit 2 ;; esac
    printf '%s\n' "$uuid" | LC_ALL=C grep -Eq '^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$' || exit 2
  done
fi

if [ "${GITHUB_ACTIONS:-}" != true ] || [ "${RUNNER_ENVIRONMENT:-}" != github-hosted ] ||
   [ "${RUNNER_OS:-}" != macOS ] || [ "${GITHUB_REPOSITORY:-}" != irinery/pocketwiki ] ||
   [ "$(uname -s)" != Darwin ] || [ "$(id -u)" = 0 ]; then
  echo 'Isolated GitHub-hosted macOS fixture required' >&2
  exit 2
fi

uid=$(id -u)
gid=$(id -g)
# The enclosing directory stays root-only during provisioning. After the
# handoff there are no more privileged operations beneath that path.
outer=$(sudo -n /usr/bin/mktemp -d /private/tmp/nh-recall.XXXXXXXX)
case "$outer" in /private/tmp/nh-recall.????????) ;; *) exit 2 ;; esac
published="$outer/published"
sudo -n /bin/mkdir -m 0550 "$published"
publish_session() {
  parent=$1
  for component in v2 "$2" projects "$3" captures; do
    parent="$parent/$component"
    sudo -n /bin/mkdir -m 0550 "$parent"
  done
  session="$parent/session-$4.json"
  # Read at most one byte beyond the transfer budget, even on a bad pipe.
  # The parent cannot be traversed by the reader until the final handoff.
  /usr/bin/head -c 2097153 | sudo -n /usr/bin/tee "$session" >/dev/null
  size=$(sudo -n /usr/bin/stat -f '%z' "$session")
  [ "$size" -gt 0 ] && [ "$size" -le 2097152 ] || exit 2
  sudo -n /bin/chmod 0440 "$session"
}

if [ "$#" -eq 4 ]; then
  sudo -n /bin/mkdir -m 0550 "$published/committed"
  publish_session "$published/committed" "$2" "$3" "$4"
else
  for branch in a b; do
    case "$branch" in a) project=1 ;; b) project=2 ;; esac
    sudo -n /bin/mkdir -m 0550 "$published/$branch"
    printf '{"schema_version":1,"id":"40000000-0000-4000-8000-000000000001","messages":[{"role":"user","content":"postgres inherited immutable-project-%s"}],"events":[]}' "$branch" |
      publish_session "$published/$branch" 10000000-0000-4000-8000-000000000001 "20000000-0000-4000-8000-00000000000$project" 40000000-0000-4000-8000-000000000001
  done
fi
sudo -n /usr/bin/chgrp -R "$gid" "$published"
if [ "$#" -eq 4 ]; then
  # No payload or destination is accepted back from the coordinator. FD 3
  # carries only the final decision under the live authority reservation.
  digest=$(sudo -n /bin/cat "$session" | /usr/bin/shasum -a 256)
  printf 'STAGED %s\n' "${digest%% *}"
  IFS= read -r decision <&3 || exit 2
  [ "$decision" = ACTIVATE ] || exit 2
fi
sudo -n /usr/sbin/chown "$uid:$gid" "$outer"
printf '%s\n' "$published"
