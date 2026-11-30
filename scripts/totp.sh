# shellcheck shell=bash
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Signing in as a SuperAdmin from a test script, with the two-step part (TOTP, step 55, ADR 0043) when the api asks for it.
# Sourced by scripts/smoke-test.sh and scripts/upgrade-test.sh (and so by the seeds' after-upgrade checks). Until the api asks
# for a code, a sign-in goes straight through: the answer to the password is the signed-in account, and nothing else is sent.
#
# What the api answers (the contract step 55b builds; e2e/support/totp.ts follows the same one):
#   POST /api/auth/login, POST /api/setup, accepting a link: the signed-in account, or {"next":"totp"} / {"next":"enrol"} with a
#     half-signed-in cookie that reaches nothing but the routes below.
#   POST /api/auth/totp {"code"}                -> 200, the signed-in account (a new cookie)
#   POST /api/auth/totp/enrol {}                -> 200 {"secret","uri"} (base32 secret, shown once)
#   POST /api/auth/totp/enrol/confirm {"code"}  -> 200 {"recoveryCodes":[...],"me":{...}} (a new cookie)
#
# Needs, from the script that sources it: $base (the site's address), $work (a private folder, removed at the end) and
# compose() (docker compose for the stack). The code is made by scripts/totp-code.mjs INSIDE the api container, with the api's
# own copy of the library and its clock; set KINSHIP_TOTP_NODE=node to run it on this machine instead (the script tests do).
#
# Secrets: each account's secret is kept in $work/totp/ (mode 600), never in a variable, an argument or the output. It reaches
# node on standard input only. Every function here turns `set -x` tracing off while it runs and back on afterwards, so neither
# the secret, the codes nor the recovery codes show in a trace. (The password is the caller's argument: the caller's own traced
# command line shows it, as it always has for login_status.)

totp_js="$(cat "$(dirname "${BASH_SOURCE[0]}")/totp-code.mjs")"

# The folder for the secrets, one file set per account: <key>.secret, <key>.step (the last step used), <key>.recovery.
totp_dir() { mkdir -p "$work/totp" && chmod 700 "$work/totp" && printf '%s' "$work/totp"; }
totp_key() { printf '%s' "$1" | tr -c 'A-Za-z0-9._-' '_'; }

# Runs the code helper; its standard input is the secret.
totp_node() {
  if [ -n "${KINSHIP_TOTP_NODE:-}" ]; then
    "$KINSHIP_TOTP_NODE" --input-type=module -e "$totp_js" -- "$@"
  else
    compose exec -T api node --input-type=module -e "$totp_js" -- "$@"
  fi
}

# totp_post <jar> <path> <json> <answer-file>: a POST with the cookie jar read and updated; prints the HTTP status.
totp_post() {
  curl -s -H 'X-KinShip-Request: 1' -H 'Content-Type: application/json' -H "Origin: ${base}" -b "$1" -c "$1" \
    -d "$3" -o "$4" -w '%{http_code}' "${base}$2"
}

# totp_next <answer-file>: what the api wants next ("totp", "enrol"), or nothing when the answer is the signed-in account.
totp_next() {
  python3 -c 'import json,sys
try: d = json.load(sys.stdin)
except Exception: d = {}
print(d.get("next", "") if isinstance(d, dict) else "")' <"$1"
}

# totp_code <email>: prints the next code for that account and records its step (scripts/totp-code.mjs has the rule).
totp_code() {
  local dir key out
  dir="$(totp_dir)" && key="$(totp_key "$1")" || return 1
  [ -s "$dir/$key.secret" ] || { echo "totp: no secret kept for $1" >&2; return 1; }
  if [ -s "$dir/$key.step" ]; then
    out="$(totp_node --last-step "$(cat "$dir/$key.step")" <"$dir/$key.secret")" || return 1
  else
    out="$(totp_node <"$dir/$key.secret")" || return 1
  fi
  printf '%s' "${out#* }" >"$dir/$key.step"
  printf '%s' "${out%% *}"
}

# totp_finish_quiet <jar> <email> <answer-file>: finishes a sign-in the api answered with <answer-file> (the answer to the
# password, to setup or to a link). Prints the final HTTP status: 200 when signed in. Call totp_finish, which hides tracing.
totp_finish_quiet() {
  local jar="$1" email="$2" answer="$3" next code status dir key
  next="$(totp_next "$answer")"
  case "$next" in
    "")
      printf '200'
      ;;
    totp)
      code="$(totp_code "$email")" || { printf 'no-code'; return 0; }
      totp_post "$jar" /api/auth/totp "{\"code\":\"${code}\"}" "$answer"
      ;;
    enrol)
      status="$(totp_post "$jar" /api/auth/totp/enrol '{}' "$answer")"
      [ "$status" = 200 ] || { printf '%s' "$status"; return 0; }
      dir="$(totp_dir)" && key="$(totp_key "$email")"
      # A new secret replaces any kept one (a restore of a backup from before two-step sign-in asks for a new enrolment).
      rm -f "$dir/$key.step" "$dir/$key.recovery"
      (umask 077 && python3 -c 'import json,sys; sys.stdout.write(json.load(sys.stdin)["secret"])' <"$answer" >"$dir/$key.secret") ||
        { printf 'no-secret'; return 0; }
      code="$(totp_code "$email")" || { printf 'no-code'; return 0; }
      status="$(totp_post "$jar" /api/auth/totp/enrol/confirm "{\"code\":\"${code}\"}" "$answer")"
      [ "$status" = 200 ] && (umask 077 && python3 -c 'import json,sys; print("\n".join(json.load(sys.stdin)["recoveryCodes"]))' \
        <"$answer" >"$dir/$key.recovery")
      printf '%s' "$status"
      ;;
    *)
      printf 'unknown-next'
      ;;
  esac
}

# Runs a function with `set -x` tracing off, and turns it back on afterwards if it was on.
totp_untraced() {
  local tracing=0 result=0
  case $- in *x*) tracing=1 ;; esac
  { set +x; } 2>/dev/null
  "$@" || result=$?
  if [ "$tracing" = 1 ]; then set -x; fi
  return "$result"
}

totp_finish() { totp_untraced totp_finish_quiet "$@"; }

kinship_sign_in_quiet() {
  local email="$1" password="$2" jar="$3" answer status
  answer="$(umask 077 && mktemp "$work/totp-answer.XXXXXX")"
  status="$(totp_post "$jar" /api/auth/login "$(printf '{"email":"%s","password":"%s"}' "$email" "$password")" "$answer")"
  [ "$status" = 200 ] && status="$(totp_finish_quiet "$jar" "$email" "$answer")"
  rm -f "$answer"
  printf '%s' "$status"
}

# kinship_sign_in <email> <password> <jar>: signs in with that cookie jar, the two-step part included when the api asks for
# it. Prints the final HTTP status: 200 when signed in. Any account: for a Member or a User it is an ordinary sign-in.
kinship_sign_in() { totp_untraced kinship_sign_in_quiet "$@"; }

# totp_state_save <name> / totp_state_load <name>: keep the secrets that go with a backup, and put them back after restoring
# it (the backup brings back the secret it was made with, which a later enrolment may have replaced here). The last steps
# used are NOT put back: the ones kept here are at least as late as the backup's, and a later one is always safe to go on from.
totp_state_save() {
  local dir
  dir="$(totp_dir)" || return 1
  rm -rf "$dir/saved-$1" && mkdir -m 700 "$dir/saved-$1" || return 1
  find "$dir" -maxdepth 1 -type f \( -name '*.secret' -o -name '*.recovery' \) -exec cp -p {} "$dir/saved-$1/" \;
}
totp_state_load() {
  local dir
  dir="$(totp_dir)" || return 1
  [ -d "$dir/saved-$1" ] || return 0
  find "$dir" -maxdepth 1 -type f \( -name '*.secret' -o -name '*.recovery' \) -delete
  find "$dir/saved-$1" -maxdepth 1 -type f -exec cp -p {} "$dir/" \;
}

# totp_leak_check: reads text (logs) on standard input; fails when any kept secret or recovery code is in it. It never prints
# what it found or what it looked for (the patterns go to grep as a file, not as arguments).
totp_leak_check_quiet() {
  local dir patterns found=1
  dir="$(totp_dir)" || return 1
  patterns="$(umask 077 && mktemp "$work/totp-patterns.XXXXXX")"
  find "$dir" -type f \( -name '*.secret' -o -name '*.recovery' \) -exec sh -c 'cat "$1"; echo' _ {} \; | grep -v '^$' >"$patterns" || true
  if [ -s "$patterns" ] && grep -q -F -f "$patterns"; then found=0; else cat >/dev/null; fi
  rm -f "$patterns"
  [ "$found" = 1 ]
}
totp_leak_check() { totp_untraced totp_leak_check_quiet "$@"; }
