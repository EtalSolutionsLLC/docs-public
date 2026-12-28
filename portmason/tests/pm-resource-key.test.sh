#!/usr/bin/env bash
# Cloud resources are named for a service's stack-qualified label ("${STACK}-worker"), not its Compose
# key, so renaming a key (worker -> nft-studio-worker, to keep bare names off shared networks) never
# makes a cloud platform create a second app, queue or schedule beside the first. Every adapter's
# resource_name goes through pm_compose_resource_key; services without a label keep their key.
set -euo pipefail
TEST_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
PORTMASON_SHARE="$(cd -- "${TEST_DIR}/.." && pwd -P)"
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

die() { printf 'die: %s\n' "$*" >&2; return 1; }
log() { :; }
have() { command -v "$1" >/dev/null; }
extract() { eval "$(sed -n "/^${1}() {/,/^}/p" "$2")"; }
for fn in pm_compose_load_model pm_compose_resource_key; do extract "$fn" "${PORTMASON_SHARE}/pm-helpers-db"; done

export STACK=nft-studio-prd
PM_COMPOSE_MODEL_JSON='{"services":{
  "nft-studio-web":{"image":"nft-studio-prd-app:latest","build":{},"labels":{"solutions.etal.service":"nft-studio-prd-web"}},
  "nft-studio-worker":{"image":"nft-studio-prd-app:latest","labels":{"solutions.etal.service":"nft-studio-prd-worker"},"depends_on":{"nft-studio-queue":{}}},
  "nft-studio-queue":{"image":"public.ecr.aws/docker/library/rabbitmq:4.1-alpine","labels":{"solutions.etal.service":"nft-studio-prd-queue"}},
  "legacy":{"image":"busybox"}
}}'
PROJECT_SERVICES=""
export PM_COMPOSE_MODEL_JSON PROJECT_SERVICES
pm_compose_load_model

key() { jq -r --arg s "$1" '.[] | select(.service == $s) | .resource_key' <<<"$PROJECT_SERVICES"; }
[[ "$(key nft-studio-web)" == web ]] || fail "web's resource key: $(key nft-studio-web)"
[[ "$(key nft-studio-worker)" == worker ]] || fail "worker's resource key"
[[ "$(key nft-studio-queue)" == queue ]] || fail "queue's resource key"
[[ "$(key legacy)" == legacy ]] || fail "an unlabelled service keeps its Compose key"

expect() { local got; pm_compose_resource_key got "$1"; [[ "$got" == "$2" ]] || fail "$1 became $got, not $2"; }
expect nft-studio-worker worker
expect nft-studio-worker-scheduled worker-scheduled
expect nft-studio-web web
expect legacy legacy
expect something-else something-else

# Every adapter names the renamed services as before the rename.
names=()
for script in pm-helpers-azure pm-helpers-aws pm-deploy-gcp; do
    (
        pm_slug() { local v="${2,,}"; v="$(printf '%s' "$v" | sed 's/[^a-z0-9-]/-/g; s/-\{2,\}/-/g; s/^-//; s/-$//')"; printf -v "$1" '%s' "$v"; }
        pm_azure_slug() { pm_slug "$@"; }
        extract resource_name "${PORTMASON_SHARE}/${script}"
        resource_name web nft-studio-web
        resource_name worker nft-studio-worker
        resource_name scheduled nft-studio-worker-scheduled
        [[ "$web $worker $scheduled" == "nft-studio-prd-web nft-studio-prd-worker nft-studio-prd-worker-scheduled" ]] \
            || fail "$script named them: $web $worker $scheduled"
    ) || exit 1
done

# The Azure queue names and GCP service accounts follow the same key.
grep -Fq 'pm_compose_resource_key queue_name "$queue_name"' "${PORTMASON_SHARE}/pm-helpers-azure" || fail "the worker's Service Bus queue isn't named by resource key"
grep -Fq 'pm_compose_resource_key queue_key "$queue_service"' "${PORTMASON_SHARE}/pm-provision-azure" || fail "provisioned Service Bus queues aren't named by resource key"
grep -Fq 'pm_compose_resource_key queue "$queue"' "${PORTMASON_SHARE}/pm-deploy-azure" || fail "Logic App schedules don't send to the resource-key queue"
grep -Fq 'pm_compose_resource_key service "$service"' "${PORTMASON_SHARE}/pm-deploy-gcp" || fail "GCP names aren't by resource key"

printf 'PASS: renaming a Compose key keeps its cloud resources\n'
