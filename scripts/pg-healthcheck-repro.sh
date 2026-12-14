#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Shows why the db healthcheck must not run pg_isready through a shell (fixed in 0.4.0).
#
#   scripts/pg-healthcheck-repro.sh <form> [cycles]
#
# <form> is one of:
#   old        compose.yml up to 0.3.x: ['CMD-SHELL', 'pg_isready ...'], timeout 3s, no -t
#   old-init   the same, with init: true on the db service
#   new        the db healthcheck of this checkout's compose.yml, copied from it (from 0.4.0: ['CMD', 'pg_isready', ..., '-t', '3'])
#   new-shell  the form the CI service container uses: ['CMD-SHELL', 'exec pg_isready ... -t 3'], timeout 5s
#   new-killed the new form with timeout 1s, so that Docker itself kills pg_isready (no shell to leave it behind)
#
# It starts postgres:18 with that healthcheck, waits until it is healthy, and then, <cycles> times (default 5): freezes the
# postmaster (SIGSTOP, sent from outside the container, as a stand-in for a host too busy to answer) long enough for the check
# to time out, lets it run again, and counts what Postgres logged. With a shell in between, Docker kills only the shell when the
# check times out; pg_isready is left behind, is adopted by PID 1 (the postmaster), and when it exits with code 2 ("no response")
# the postmaster takes it for a crashed backend: "untracked child process ... exited with exit code 2", then it ends every
# connection and runs crash recovery.
#
# Needs Docker and permission to start a container with --pid=host (the one that sends the signals). Removes everything after.
set -euo pipefail

form="${1:?usage: pg-healthcheck-repro.sh <old|old-init|new|new-shell|new-killed> [cycles]}"
cycles="${2:-5}"
stall="${STALL_SECONDS:-12}"
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
work="$(mktemp -d)"
project="kinship-hc-repro-${form}"
compose() { docker compose --project-name "$project" --project-directory "$work" "$@"; }
cleanup() {
  # A frozen postmaster would make "down" wait for its stop timeout; let it run first.
  [ -n "${host_pid:-}" ] && signal CONT "$host_pid" >/dev/null 2>&1 || true
  compose down --volumes --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
# The postmaster is PID 1 in its container, and the kernel ignores SIGSTOP sent to a namespace's PID 1 from inside it.
signal() { docker run --rm --pid=host alpine:3 kill "-$1" "$2"; }

case "$form" in
  old | old-init)
    healthcheck="    healthcheck:
      test: ['CMD-SHELL', 'pg_isready -U \"\$\${POSTGRES_USER}\" -d \"\$\${POSTGRES_DB}\"']
      interval: 5s
      timeout: 3s
      retries: 10
      start_period: 10s"
    ;;
  new | new-killed)
    # The db healthcheck of this checkout's compose.yml, as shipped (its ${DB_OWNER_USER:-kinship} names resolve to kinship).
    healthcheck="$(awk '/^  db:/ { db = 1; next } db && /^  [a-z]/ { db = 0 }
      db && /^    healthcheck:/ { hc = 1; print; next } hc && /^      / { print; next } { hc = 0 }' "$repo/compose.yml")"
    [ -n "$healthcheck" ] || { echo "no db healthcheck found in $repo/compose.yml" >&2; exit 2; }
    # new-killed: a 1s timeout, shorter than pg_isready's -t, so that Docker itself kills pg_isready.
    [ "$form" = "new-killed" ] && healthcheck="$(printf '%s\n' "$healthcheck" | sed -E 's/^(      timeout:).*/\1 1s/')"
    ;;
  new-shell)
    healthcheck="    healthcheck:
      test: ['CMD-SHELL', 'exec pg_isready -U kinship -d kinship -t 3']
      interval: 5s
      timeout: 5s
      retries: 10"
    ;;
  *) echo "unknown form: $form" >&2; exit 2 ;;
esac
init=""
[ "$form" = "old-init" ] && init="    init: true"

cat > "$work/compose.yml" <<EOF
services:
  db:
    image: postgres:18
    environment:
      POSTGRES_USER: kinship
      POSTGRES_PASSWORD: repro-only
      POSTGRES_DB: kinship
${init}
${healthcheck}
EOF

echo "== form $form, $cycles cycles, postmaster frozen ${stall}s each"
sed -n '/healthcheck:/,$p' "$work/compose.yml"
compose up -d --wait --wait-timeout 120 >/dev/null
container="$(compose ps -q db)"
host_pid="$(docker inspect -f '{{.State.Pid}}' "$container")"
# With init: true, PID 1 is docker-init and the postmaster is its child.
if [ "$form" = "old-init" ]; then
  host_pid="$(pgrep -P "$host_pid" | sed -n 1p)"
fi

count() { compose logs --no-color db 2>&1 | grep -c "$1" || true; }
for i in $(seq 1 "$cycles"); do
  signal STOP "$host_pid"
  sleep "$stall"
  # Proof that the check really failed while the postmaster was frozen (and how: exit code or Docker's timeout message).
  failing="$(docker inspect -f '{{.State.Health.FailingStreak}}' "$container")"
  last="$(docker inspect -f '{{json .State.Health.Log}}' "$container" |
    python3 -c 'import json,sys; l=json.load(sys.stdin)[-1]; print("exit", l["ExitCode"], repr(l["Output"].strip()[:70]))')"
  signal CONT "$host_pid"
  # Let Postgres reap, recover if it has to, and the check go green again.
  sleep 8
  for _ in $(seq 1 30); do
    [ "$(docker inspect -f '{{.State.Health.Status}}' "$container")" = "healthy" ] && break
    sleep 1
  done
  printf 'cycle %s: failing streak while frozen=%s (last check: %s) untracked=%s resets=%s health=%s\n' "$i" "$failing" "$last" \
    "$(count 'untracked child process')" "$(count 'terminating any other active server processes')" \
    "$(docker inspect -f '{{.State.Health.Status}}' "$container")"
done

echo "-- what Postgres logged about untracked children:"
compose logs --no-color db 2>&1 | grep 'untracked child process' || echo "(nothing)"
printf 'RESULT form=%s cycles=%s untracked=%s resets=%s\n' "$form" "$cycles" \
  "$(count 'untracked child process')" "$(count 'terminating any other active server processes')"
