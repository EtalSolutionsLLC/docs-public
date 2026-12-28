#!/usr/bin/env bash
# A throwaway Portmason project for tests that source Portmason modules: they run Portmason's normal
# bootstrap, which needs a project identity and encrypts the files it generates. Sourcing this makes
# a temporary project with a dev .env and a single-use age key, and cds into it; it's removed on exit.
#
#   . "$(dirname -- "${BASH_SOURCE[0]}")/support/project.sh"   # then source Portmason modules
#
# PM_TEST_PROJECT is the project's folder. Extra .env lines can be appended before sourcing modules.

PM_TEST_PROJECT="$(mktemp -d)"
trap 'rm -rf -- "$PM_TEST_PROJECT"' EXIT

age-keygen -o "$PM_TEST_PROJECT/.age-key.txt" 2>/dev/null
SOPS_AGE_KEY_FILE="$PM_TEST_PROJECT/.age-key.txt"
SOPS_AGE_RECIPIENTS="$(age-keygen -y "$SOPS_AGE_KEY_FILE")"
export SOPS_AGE_KEY_FILE SOPS_AGE_RECIPIENTS PM_TEST_PROJECT

cat > "$PM_TEST_PROJECT/.env" <<ENV
APP_SLUG=pmtest
DEPLOY_ENV=dev
STACK=pmtest-dev
PROJECT_ID=pmtest-1700000000
DEPLOYMENT_ID=pmtest-1700000000
RUNTIME_ADAPTER_CODE=bash-env
ENV
printf '1700000000\n' > "$PM_TEST_PROJECT/.project_timestamp"
cd -- "$PM_TEST_PROJECT"
