#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

cat > "$TMP/test-summary.sh" <<SCRIPT
#!/usr/bin/env bash
set -euo pipefail
PORTMASON_SHARE="$HERE"
PORTMASON_PROJECT_ROOT="$TMP"
DEPLOY_ENV=dev
SCRIPT_DIR="$TMP"
PROJECT_ROOT="$TMP"
ENV_FILE="$TMP/.env"
: > "$TMP/.env"
. "$HERE/pm-helpers" --read-only
pm_error_summary_reset
log ERROR "first failure" "phase=configuration" "rc=2"
log CRITICAL "second failure" "phase=deploy" "rc=7"
pm_error_summary_print
pm_error_summary_print
SCRIPT
chmod +x "$TMP/test-summary.sh"

output="$($TMP/test-summary.sh 2>&1 || true)"
grep -Fq 'Error summary: 2 recorded item(s).' <<<"$output"
grep -Eq '\[ERROR\].* 1\. first failure phase=configuration rc=2$' <<<"$output"
grep -Eq '\[CRITICAL\].* 2\. second failure phase=deploy rc=7$' <<<"$output"
[[ "$(grep -Fc 'Error summary:' <<<"$output")" -eq 1 ]]

# pm-setup prints the summary when it finishes.
grep -Fq 'pm_error_summary_print' "$HERE/pm-setup"

printf 'pm-error-summary-build-093: PASS\n'
