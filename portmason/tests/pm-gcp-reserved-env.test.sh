#!/usr/bin/env bash
set -euo pipefail

# The GCP deploy's environment files are SOPS-encrypted JSON (handed to gcloud decrypted in memory).
# Cloud Run sets PORT and K_* itself and refuses a deploy that sets them, so they're filtered out;
# the scheduled-work queue's settings are added for its worker. Encrypted with a single-use age key.
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT

age-keygen -o "$tmp/age-key.txt" 2>/dev/null
export SOPS_AGE_KEY_FILE="$tmp/age-key.txt"
SOPS_AGE_RECIPIENTS="$(age-keygen -y "$SOPS_AGE_KEY_FILE")"
export SOPS_AGE_RECIPIENTS

. "$(dirname -- "${BASH_SOURCE[0]}")/support/definitions.sh"
. "$root/pm-helpers-db" --minimal
pm_test_load_definitions "$root/pm-deploy-gcp"
# The queue settings (ensure_queue_vars) come from the GCP runtime helpers.
export APP_SLUG="${APP_SLUG:-reviewnudge}"
pm_test_load_definitions "$root/pm-helpers-gcp"
# The test gives the services model itself (PROJECT_SERVICES below), instead of Docker Compose's.
pm_compose_load_model() { :; }

encrypt() { python3 "$root/pm-secret.py" encrypt-file "$1" --format json; }
decrypted() { local plaintext; pm_decrypt_file "$1" plaintext; printf '%s\n' "$plaintext"; }

env_file="$tmp/runtime.env.json"
printf '%s\n' '{"PORT": "3080", "K_SERVICE": "stale", "K_REVISION": "stale", "K_CONFIGURATION": "stale",
  "NODE_ENV": "production", "APP_HOST": "reviewnudge.etal.solutions"}' | encrypt "$env_file"
! grep -Fq 'reviewnudge.etal.solutions' "$env_file" || { echo 'FAIL: the environment file is not encrypted' >&2; exit 1; }

pm_gcp_filter_reserved_env_file "$env_file"
decrypted "$env_file" | jq -e '(has("PORT") or has("K_SERVICE") or has("K_REVISION") or has("K_CONFIGURATION")) | not' >/dev/null
decrypted "$env_file" | jq -e '.NODE_ENV == "production" and .APP_HOST == "reviewnudge.etal.solutions"' >/dev/null

export STACK=reviewnudge-prd
export DEPLOYMENT_ID=reviewnudge-prd-1778712786
export PROJECT_SERVICES='[{"service":"inbound-worker","role":"worker","queue_consume":"inbound-events","queue_path":"/api/inbound-events"}]'
pm_gcp_append_queue_env "$env_file"
decrypted "$env_file" | jq -e '.PM_QUEUE_PROVIDER == "pubsub"
  and .PM_QUEUE_PROJECT == "reviewnudge-prd-1778712786"
  and .PM_QUEUE_TOPIC == "reviewnudge-prd-inbound-worker"
  and .PM_QUEUE_PUSH_PATH == "/api/inbound-events"
  and .PM_QUEUE_SUBSCRIPTION == "reviewnudge-prd-inbound-worker-pull"
  and .NODE_ENV == "production"' >/dev/null

echo "PASS: GCP reserved environment variables are filtered"
