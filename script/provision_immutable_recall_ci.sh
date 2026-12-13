#!/bin/sh
# Two read-only project namespaces on a fresh, disposable GitHub-hosted Mac.
# Only OS utilities run as root. Workers, test binaries and compilation stay
# under the unprivileged runner UID. No existing project directory is used.
set -eu
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH
umask 077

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
for branch in a b; do
  case "$branch" in a) project=1 ;; b) project=2 ;; esac
  parent="$published"
  for component in "$branch" v2 10000000-0000-4000-8000-000000000001 projects "20000000-0000-4000-8000-00000000000$project" captures; do
    parent="$parent/$component"
    sudo -n /bin/mkdir -m 0550 "$parent"
  done
  session="$parent/session-40000000-0000-4000-8000-000000000001.json"
  printf '{"schema_version":1,"id":"40000000-0000-4000-8000-000000000001","messages":[{"role":"user","content":"postgres inherited immutable-project-%s"}],"events":[]}' "$branch" |
    sudo -n /usr/bin/tee "$session" >/dev/null
  sudo -n /bin/chmod 0440 "$session"
done
sudo -n /usr/bin/chgrp -R "$gid" "$published"
sudo -n /usr/sbin/chown "$uid:$gid" "$outer"
printf '%s\n' "$published"
