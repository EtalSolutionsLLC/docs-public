#!/usr/bin/env bash
# Every service that uses the queue gets the Service Bus settings on Azure: the worker that
# consumes it, and the scheduler and web app that publish to it. (A publisher used to get none,
# fell back to the local "queue" host, and its scheduled tasks never ran.)
set -euo pipefail
TEST_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
PORTMASON_SHARE="$(cd -- "${TEST_DIR}/.." && pwd -P)"

eval "$(sed -n '/^pm_azure_service_env_json() {/,/^}/p' "${PORTMASON_SHARE}/pm-helpers-azure")"
pm_portmason_all_env_kv_nul() { printf 'APP_SLUG\0nft-studio\0'; }
die() { printf 'die: %s\n' "$*" >&2; exit 1; }

AZURE_SERVICE_BUS_NAMESPACE=ns-1
AZURE_IDENTITY_CLIENT_ID=client-1
PROJECT_SERVICES='[
  {"service":"queue","role":"queue","queue_publish":"","queue_consume":"","queue_delivery":"scheduled"},
  {"service":"worker","role":"worker","queue_publish":"","queue_consume":"queue"},
  {"service":"scheduler","role":"scheduler","queue_publish":"queue","queue_consume":"","environment":{"SCHEDULE_MINT_SYNC":"*/5 * * * *|run"}},
  {"service":"web","role":"web","queue_publish":"queue","queue_consume":""},
  {"service":"static","role":"web","queue_publish":"","queue_consume":""}
]'

value() { jq -r --arg n "$2" '.[] | select(.name == $n) | .value' <<<"$1"; }
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

for service in worker scheduler web; do
    env_json="$(pm_azure_service_env_json "$service")"
    [[ "$(value "$env_json" PM_QUEUE_PROVIDER)" == service-bus ]] || fail "$service has no PM_QUEUE_PROVIDER"
    [[ "$(value "$env_json" PM_QUEUE_NAMESPACE)" == ns-1 ]] || fail "$service has no PM_QUEUE_NAMESPACE"
    [[ "$(value "$env_json" PM_QUEUE_NAME)" == queue ]] || fail "$service has no PM_QUEUE_NAME"
    [[ "$(value "$env_json" PM_IDENTITY_CLIENT_ID)" == client-1 ]] || fail "$service has no PM_IDENTITY_CLIENT_ID"
done
[[ "$(value "$(pm_azure_service_env_json scheduler)" SCHEDULE_MINT_SYNC)" == '*/5 * * * *|run' ]] || fail "scheduler lost its schedule"
[[ -z "$(value "$(pm_azure_service_env_json static)" PM_QUEUE_PROVIDER)" ]] || fail "a service without the queue got queue settings"
printf 'ok: Azure queue settings reach consumers and publishers\n'
