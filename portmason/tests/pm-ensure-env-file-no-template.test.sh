#!/usr/bin/env bash
# ensure_env_file uses ENV_FILE when present and never creates one from a template.
set -euo pipefail

TEST_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
SHARE="$(cd -- "$TEST_DIR/.." && pwd -P)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }

# Stub share: records pm-secret.py calls and emits a fixed export; reads no configuration.
STUB="$TMP/share"
mkdir -p "$STUB"
cat > "$STUB/pm-secret.py" <<'PY'
import os, sys
with open(os.environ["PM_TEST_CALLS"], "a") as calls:
    calls.write(sys.argv[1] + "\n")
if sys.argv[1] == "resolve-env":
    print("export PM_TEST_RESOLVED=yes")
PY

run_case() {
    local dir="$1"
    (
        cd "$dir"
        die() { echo "ERROR: $*" >&2; exit "${2:-1}"; }
        env_init_set() { export "$1=$2"; }
        # shellcheck disable=SC1090
        source <(sed -n '/^ensure_env_file() {/,/^}/p' "$SHARE/pm-helpers")
        IN_CONTAINER=false; unset __ENVFILE_LOADED PM_TEST_RESOLVED
        PORTMASON_SHARE="$STUB" ENV_FILE="$dir/.env" SITE_DIR="$dir" DEPLOY_ENV=dev \
            PM_TEST_CALLS="$dir/calls" ensure_env_file 2>"$dir/stderr"
        printf '%s\n' "${PM_TEST_RESOLVED:-no}" > "$dir/resolved"
    )
}

# 1. No ENV_FILE and a template beside it: nothing is copied, the run continues, nothing is resolved or serialized.
absent="$TMP/absent"
mkdir -p "$absent"
: > "$absent/.env.example"
run_case "$absent" || fail "absent ENV_FILE should not stop ensure_env_file"
[[ ! -e "$absent/.env" ]] || fail "a .env was created from a template"
[[ ! -s "$absent/calls" ]] || fail "pm-secret.py was called without ENV_FILE: $(tr '\n' ' ' < "$absent/calls")"
[[ "$(cat "$absent/resolved")" == no ]] || fail "environment resolved without ENV_FILE"
grep -q 'continuing with the injected environment' "$absent/stderr" || fail "missing ENV_FILE notice"

# 2. ENV_FILE present (an empty marker; the stub never reads it): resolved and serialized as before.
present="$TMP/present"
mkdir -p "$present"
: > "$present/.env"
run_case "$present" || fail "present ENV_FILE should load"
[[ "$(tr '\n' ' ' < "$present/calls")" == "resolve-env write-resolved-env " ]] \
    || fail "expected resolve-env then write-resolved-env, got: $(tr '\n' ' ' < "$present/calls")"
[[ "$(cat "$present/resolved")" == yes ]] || fail "resolved exports were not loaded"

# 3. No template-copy code remains.
! grep -nE 'env\.example|ENV_EXAMPLE_SRC' "$SHARE/pm-helpers" "$SHARE/pm-clone-project" \
    || fail "template references remain"

echo "PASS pm-ensure-env-file-no-template"
