#!/usr/bin/env bash
# pm-util-render-env - renders plain text from standard input (pm-ensure-external-networks pipes
# network names through it), including Compose's required form ${VAR:?message}.
set -euo pipefail
here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
render="${here}/pm-util-render-env"

out="$(printf 'nft-studio-${DEPLOY_ENV:?DEPLOY_ENV required}_internal\nproxy\n' | DEPLOY_ENV=dev "$render" -)"
[[ "$out" == $'nft-studio-dev_internal\nproxy' ]] || { echo "FAIL: stdin render gave: $out"; exit 1; }

if err="$(printf 'x-${DEPLOY_ENV:?DEPLOY_ENV required}\n' | env -u DEPLOY_ENV "$render" - 2>&1)"; then
  echo "FAIL: a missing required variable rendered: $err"; exit 1
fi
[[ "$err" == *"DEPLOY_ENV: DEPLOY_ENV required"* ]] || { echo "FAIL: unexpected error: $err"; exit 1; }

out="$(printf '${EMPTY?unset only}|${A:-d}\n' | EMPTY= "$render" -)"
[[ "$out" == '|d' ]] || { echo "FAIL: ? or :- gave: $out"; exit 1; }
echo "PASS pm-util-render-env stdin"
