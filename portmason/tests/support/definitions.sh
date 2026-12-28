#!/usr/bin/env bash
# Loads a Portmason entry-point module's functions without running it: most modules end with
# `main "$@"`, which would run a deploy or provision. Its helpers load with --minimal (definitions
# only), as tests of single functions need no project.
#
#   . "$(dirname -- "${BASH_SOURCE[0]}")/support/definitions.sh"
#   pm_test_load_definitions "$root/pm-deploy-gcp"

pm_test_load_definitions() {
    local module="${1:?module required}"
    # Sourced through a pipe, the module can't find its own folder: tell it, unless the test has.
    : "${PORTMASON_SHARE:=$(cd -- "$(dirname -- "$module")" && pwd -P)}"
    export PORTMASON_SHARE
    # shellcheck disable=SC1090
    . <(sed -E '/^main "\$@"\s*$/d' "$module") --minimal
}
