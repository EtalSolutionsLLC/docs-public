#!/usr/bin/env bash
set -euo pipefail

# A GCP queue worker on the multisaas foundation 0.19 takes Pub/Sub pushes (the default): the deploy
# makes <topic>-push posting to the worker with a 600 s ack deadline, removes any pull subscription, and
# lets the worker scale to zero (no minimum instances, CPU only while a request runs). With
# PM_QUEUE_DELIVERY_MODE=pull (foundations 0.15-0.18) it makes <topic>-pull, lets the worker's account
# pull from it, names it in PM_QUEUE_SUBSCRIPTION and keeps one worker instance running with CPU.
# A fake gcloud records every call; the real gcloud is never run.
source_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
temp_dir="$(mktemp -d)"
trap 'rm -rf -- "$temp_dir"' EXIT INT TERM
trace="$temp_dir/gcloud.trace"
log_file="$temp_dir/log.txt"

printf '#!/usr/bin/env bash\n:\n' > "$temp_dir/pm-helpers"
sed '$d' "$source_dir/pm-deploy-gcp" > "$temp_dir/pm-deploy-gcp"
cp "$source_dir/pm-helpers-gcp" "$temp_dir/pm-helpers-gcp"
export PORTMASON_SHARE="$temp_dir" APP_SLUG=stack
. "$temp_dir/pm-deploy-gcp"
. "$temp_dir/pm-helpers-gcp"

resource_name() { printf -v "$1" 'stack-%s' "$2"; }
runtime_service_account() { printf -v "$1" '%s@project.iam.gserviceaccount.com' "$2"; }
env_init_set() { printf -v "$1" '%s' "$2"; export "$1"; }
log() { printf '%s\n' "$*" >>"$log_file"; }
die() { printf 'DIE: %s\n' "$1" >>"$log_file"; return "${2:-1}"; }

# Subscriptions listed in EXISTING describe successfully; everything else doesn't exist yet.
EXISTING=""
gcloud() {
    printf '%q ' "$@" >>"$trace"; printf '\n' >>"$trace"
    if [[ "$1 $2 $3" == "pubsub subscriptions describe" ]]; then
        [[ " $EXISTING " == *" $4 "* ]]
        return
    fi
    if [[ "$1 $2 $3" == "pubsub topics describe" ]]; then return 1; fi
    if [[ "$1 $2" == "projects describe" ]]; then printf '123\n'; fi
    return 0
}

fail() { echo "FAIL: $*" >&2; echo "--- gcloud calls:" >&2; cat "$trace" >&2; exit 1; }
called() { grep -Eq -- "$1" "$trace"; }

export DEPLOYMENT_ID=project REGION=us-central1
export PROJECT_SERVICES='[{"service":"worker","role":"worker","queue_consume":"inbound-events","queue_path":"/api/inbound-events"},
  {"service":"web","role":"web","queue_publish":"inbound-events"}]'
worker_account='worker@project.iam.gserviceaccount.com'

# --- pull, chosen for a foundation before 0.19, with its old push subscription still there -----------
export PM_QUEUE_DELIVERY_MODE=pull
: >"$trace"
EXISTING="stack-worker-push"
ensure_pubsub_queue worker "$worker_account" https://worker.run.app
called '^pubsub subscriptions create stack-worker-pull --topic stack-worker ' || fail 'pull: <topic>-pull is created'
! grep -E '^pubsub subscriptions create stack-worker-pull' "$trace" | grep -q -- '--push-endpoint' || fail 'pull: no push endpoint'
grep -E '^pubsub subscriptions create stack-worker-pull' "$trace" | grep -q -- '--dead-letter-topic stack-worker-dead-letter --max-delivery-attempts 5' \
    || fail 'pull: dead-letter and retry policy kept'
called "^pubsub subscriptions add-iam-policy-binding stack-worker-pull .*serviceAccount:${worker_account} --role roles/pubsub.subscriber" \
    || fail "pull: the worker's account may pull"
called '^pubsub subscriptions add-iam-policy-binding stack-worker-pull .*gcp-sa-pubsub.*roles/pubsub.subscriber' || fail 'pull: Pub/Sub may dead-letter'
called '^pubsub topics add-iam-policy-binding stack-worker .*serviceAccount:web@project.iam.gserviceaccount.com --role roles/pubsub.publisher' \
    || fail 'pull: publishers may publish'
called '^pubsub subscriptions delete stack-worker-push --project project --quiet' || fail 'pull: the old push subscription is removed'
! called 'roles/run.invoker' || fail 'pull: nothing invokes the worker over HTTP'
! called 'serviceAccountTokenCreator' || fail 'pull: no push tokens'

# Again, now that it exists: updated in place, nothing removed.
: >"$trace"
EXISTING="stack-worker-pull"
ensure_pubsub_queue worker "$worker_account" https://worker.run.app
called '^pubsub subscriptions update stack-worker-pull ' || fail 'pull: an existing pull subscription is updated'
! called 'subscriptions (create|delete)' || fail 'pull: a second deploy creates and deletes nothing'

# The worker's environment names the subscription.
ensure_queue_vars() { env_init_set PM_QUEUE_PROJECT project; env_init_set PM_QUEUE_TOPIC stack-worker
    env_init_set PM_QUEUE_PUSH_PATH /api/inbound-events; local mode sub=""; pm_gcp_queue_delivery_mode mode || return
    [[ "$mode" != pull ]] || pm_gcp_queue_pull_subscription sub stack-worker; env_init_set PM_QUEUE_SUBSCRIPTION "$sub"; }
pm_compose_queue_worker_service() { printf -v "$1" worker; }
age-keygen -o "$temp_dir/age-key.txt" 2>/dev/null
export SOPS_AGE_KEY_FILE="$temp_dir/age-key.txt"
SOPS_AGE_RECIPIENTS="$(age-keygen -y "$SOPS_AGE_KEY_FILE")"
export SOPS_AGE_RECIPIENTS
ln -s "$source_dir/pm-secret.py" "$temp_dir/pm-secret.py"
pm_decrypt_file() { printf -v "$2" '%s' "$(sops decrypt --input-type json --output-type json "$1")"; }
env_file="$temp_dir/worker.env.json"
printf '{"NODE_ENV": "production", "PM_QUEUE_SUBSCRIPTION": "stale"}\n' | python3 "$source_dir/pm-secret.py" encrypt-file "$env_file" --format json
pm_gcp_append_queue_env "$env_file"
pm_decrypt_file "$env_file" plain
jq -e '.PM_QUEUE_PROVIDER == "pubsub" and .PM_QUEUE_SUBSCRIPTION == "stack-worker-pull" and .PM_QUEUE_TOPIC == "stack-worker"
  and .PM_QUEUE_PROJECT == "project" and .NODE_ENV == "production"' >/dev/null <<<"$plain" || fail "pull: PM_QUEUE_SUBSCRIPTION is set ($plain)"

# The worker keeps an instance running with CPU; other services don't.
pm_gcp_worker_scaling_flags flags worker worker
[[ "${flags[*]}" == "--min-instances 1 --no-cpu-throttling" ]] || fail "pull: worker scaling flags (${flags[*]})"
pm_gcp_worker_scaling_flags flags web web
[[ ${#flags[@]} -eq 0 ]] || fail 'pull: the web service scales as before'
PROJECT_SERVICES='[{"service":"cron","role":"worker"}]' pm_gcp_worker_scaling_flags flags cron worker
[[ ${#flags[@]} -eq 0 ]] || fail 'pull: a worker without a queue scales as before'
PM_QUEUE_PULL_MIN_INSTANCES=2 pm_gcp_worker_scaling_flags flags worker worker
[[ "${flags[*]}" == "--min-instances 2 --no-cpu-throttling" ]] || fail 'pull: PM_QUEUE_PULL_MIN_INSTANCES'

# --- push, the default (0.19.0): the worker scales to zero between messages ---------------------------
unset PM_QUEUE_DELIVERY_MODE
: >"$trace"
EXISTING="stack-worker-pull"
ensure_pubsub_queue worker "$worker_account" https://worker.run.app
grep -E '^pubsub subscriptions create stack-worker-push --topic stack-worker ' "$trace" \
    | grep -q -- '--push-endpoint https://worker.run.app/api/inbound-events --push-auth-service-account' || fail 'push: <topic>-push posts to the worker'
grep -E '^pubsub subscriptions create stack-worker-push ' "$trace" | grep -q -- '--ack-deadline 600 ' || fail 'push: 600 s ack deadline'
called "^run services add-iam-policy-binding stack-worker .*serviceAccount:${worker_account} --role roles/run.invoker" || fail 'push: Pub/Sub may invoke the worker'
called '^pubsub subscriptions delete stack-worker-pull ' || fail 'push: a pull subscription is removed'
! called "add-iam-policy-binding stack-worker-push .*serviceAccount:${worker_account}" || fail 'push: the worker needs no subscriber role'
pm_gcp_worker_scaling_flags flags worker worker
[[ "${flags[*]}" == "--min-instances 0 --cpu-throttling --timeout 600 --concurrency 4 --max-instances 3" ]] || fail "push: the worker scales to zero (${flags[*]})"
PM_WORKER_CONCURRENCY=2 PM_WORKER_MAX_INSTANCES=5 pm_gcp_worker_scaling_flags flags worker worker
[[ "${flags[*]}" == "--min-instances 0 --cpu-throttling --timeout 600 --concurrency 2 --max-instances 5" ]] || fail "push: concurrency and max instances (${flags[*]})"
pm_gcp_worker_scaling_flags flags web web
[[ ${#flags[@]} -eq 0 ]] || fail 'push: the web service scales as before'
printf '{"NODE_ENV": "production", "PM_QUEUE_SUBSCRIPTION": "stale"}\n' | python3 "$source_dir/pm-secret.py" encrypt-file "$env_file" --format json
pm_gcp_append_queue_env "$env_file"
pm_decrypt_file "$env_file" plain
jq -e 'has("PM_QUEUE_SUBSCRIPTION") | not' >/dev/null <<<"$plain" || fail 'push: no PM_QUEUE_SUBSCRIPTION'
jq -e '.PM_QUEUE_PUSH_PATH == "/api/inbound-events"' >/dev/null <<<"$plain" || fail 'push: PM_QUEUE_PUSH_PATH kept'

# --- anything else is refused before any change ------------------------------------------------------
export PM_QUEUE_DELIVERY_MODE=both
: >"$trace"
if ensure_pubsub_queue worker "$worker_account" https://worker.run.app; then fail 'an unknown mode is refused'; fi
grep -q 'PM_QUEUE_DELIVERY_MODE must be pull or push' "$log_file" || fail 'an unknown mode says why'
! called 'subscriptions (create|update|delete)' || fail 'an unknown mode changes nothing'

echo "PASS: GCP queue workers take Pub/Sub pushes and scale to zero by default; pull stays available"
