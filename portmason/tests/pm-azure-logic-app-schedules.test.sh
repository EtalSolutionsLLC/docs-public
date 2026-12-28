#!/usr/bin/env bash
# The Azure adapter runs a Compose scheduler's SCHEDULE_* entries as Logic Apps, never as a scheduler
# container: pm_schedule_expression turns each cron (in the scheduler's time zone) into a Logic Apps
# recurrence or refuses it, pm_azure_schedules_json lists one Logic App per task sending to the
# worker's queue, application.bicep declares them, and pm_azure_prune_schedules removes schedules
# Compose no longer has and the scheduler Container App earlier deployments ran. No cloud deploys
# the scheduler container (pm_compose_deployable_services_tsv). A fake az records what would change.
set -euo pipefail
TEST_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
PORTMASON_SHARE="$(cd -- "${TEST_DIR}/.." && pwd -P)"
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT

for script in pm-helpers-azure pm-deploy-azure; do bash -n "${PORTMASON_SHARE}/${script}"; done

# ---- the functions under test, without the rest of Portmason ---------------------------------
die() { printf 'die: %s\n' "$*" >&2; return 1; }
log() { printf '%s\n' "$*" >> "${WORK}/log.txt"; }
extract() { eval "$(sed -n "/^${1}() {/,/^}/p" "$2")"; }
for fn in pm_schedule_expression pm_azure_slug resource_name; do extract "$fn" "${PORTMASON_SHARE}/pm-helpers-azure"; done
for fn in pm_azure_schedules_json pm_azure_prune_schedules; do extract "$fn" "${PORTMASON_SHARE}/pm-deploy-azure"; done
for fn in pm_compose_queue_worker_service pm_compose_deployable_services_tsv pm_compose_resource_key; do extract "$fn" "${PORTMASON_SHARE}/pm-helpers-db"; done

# ---- cron to Logic Apps recurrence ------------------------------------------------------------
expect() {
    local cron="$1" want="$2" got
    pm_schedule_expression got "$cron" America/Los_Angeles || fail "refused $cron"
    jq -e "$want" >/dev/null <<<"$got" || fail "$cron became $got"
}
expect '*/5 * * * *' '.frequency == "Minute" and .interval == 5 and .timeZone == "Pacific Standard Time" and (.startTime | length > 0)'
expect '* * * * *' '.frequency == "Minute" and .interval == 1'
expect '17 * * * *' '.frequency == "Day" and .schedule.minutes == [17] and (.schedule.hours | length) == 24'
expect '23 */6 * * *' '.frequency == "Day" and .schedule.hours == [0,6,12,18] and .schedule.minutes == [23]'
expect '*/7 * * * *' '.frequency == "Day" and .schedule.minutes == [0,7,14,21,28,35,42,49,56]'
expect '0 9 * * 1-5' '.frequency == "Week" and .schedule.weekDays == ["Monday","Tuesday","Wednesday","Thursday","Friday"]'
expect '0 9 * * 0,7' '.schedule.weekDays == ["Sunday"]'
expect '30 2 1,15 * *' '.frequency == "Month" and .schedule.monthDays == [1,15]'
pm_schedule_expression utc '@daily' && jq -e '.timeZone == "UTC" and .schedule.hours == [0]' >/dev/null <<<"$utc" || fail "@daily in UTC"
for cron in '0 0 1 1 *' '0 0 1 * 1' '61 * * * *' 'nonsense'; do
    if pm_schedule_expression got "$cron" Etc/UTC 2>/dev/null; then fail "accepted $cron as $got"; fi
done
if pm_schedule_expression got '0 0 * * *' Mars/Base 2>/dev/null; then fail "accepted an unknown time zone"; fi

# ---- the schedules for application.bicep -----------------------------------------------------
export STACK=cowpie-prd AZURE_RESOURCE_GROUP=cowpie-prd-rg AZURE_SERVICE_BUS_NAMESPACE=cowpie-sb
export PROJECT_SERVICES='[
  {"service":"nft-studio-queue","role":"queue","image":"rabbitmq","has_build":false},
  {"service":"nft-studio-worker","role":"worker","queue_consume":"nft-studio-queue","image":"","has_build":true,"observability_component":""},
  {"service":"nft-studio-scheduler","role":"scheduler","image":"","has_build":true,"observability_component":"","schedule_timezone":"America/Los_Angeles",
   "schedules":[{"name":"mint-sync","cron":"*/5 * * * *","command":"x"},{"name":"db-backup","cron":"*/15 * * * *","command":"y"}]},
  {"service":"nft-studio-web","role":"web","image":"","has_build":true,"observability_component":""}
]'
pm_azure_schedules_json schedules
jq -e 'length == 2
    and .[0].name == "cowpie-prd-schedule-mint-sync" and .[0].task == "mint-sync" and .[0].queue == "nft-studio-queue"
    and .[0].recurrence.frequency == "Minute" and .[0].recurrence.interval == 5
    and .[1].recurrence.interval == 15' >/dev/null <<<"$schedules" || fail "schedules: $schedules"

if ( die() { exit 1; }; AZURE_SERVICE_BUS_NAMESPACE='' pm_azure_schedules_json none ) 2>/dev/null; then
    fail "schedules without a Service Bus namespace"
fi
PROJECT_SERVICES='[{"service":"web","role":"web"}]' pm_azure_schedules_json none && [[ "$none" == "[]" ]] || fail "no scheduler should mean no schedules"

# No cloud runs the scheduler container.
deployable="$(pm_compose_deployable_services_tsv | cut -f2 | sort | tr '\n' ' ')"
[[ "$deployable" == "web worker " ]] || fail "deployable roles were: $deployable"
! grep -q 'scheduler)' "${PORTMASON_SHARE}/pm-deploy-azure" || fail "pm-deploy-azure still models a scheduler container"

# ---- the template ----------------------------------------------------------------------------
template="${PORTMASON_SHARE}/share/azure/application.json"
jq -e '[.resources[] | select(.type == "Microsoft.Logic/workflows")] | length == 1
    and (.[0].properties.definition.triggers.schedule.type == "Recurrence")
    and (.[0].properties.definition.actions.publish.inputs.authentication.audience == "https://servicebus.azure.net")
    and (.[0].properties.definition.actions.publish.inputs.body.kind == "scheduled")
    and (.[0].properties.definition.actions.publish | has("retryPolicy") | not)
    and (.[0].properties.definition.actions.publish.inputs.retryPolicy.type == "exponential")' "$template" >/dev/null \
    || fail "application.json lacks the Logic App schedule sending { kind, task } to Service Bus"
grep -Fq "'Microsoft.Logic/workflows@" "${PORTMASON_SHARE}/share/azure/application.bicep" || fail "application.bicep lacks the schedules"

# ---- pruning: stale schedules and the old scheduler Container App ------------------------------
pm_azure_cli() {
    printf '%s\n' "$*" >> "${WORK}/az.txt"
    case "$*" in
        'resource list'*) printf 'cowpie-prd-schedule-mint-sync\ncowpie-prd-schedule-retired\n' ;;
        'resource show'*) [[ "$*" == *cowpie-prd-nft-studio-scheduler* ]] ;;
        *) : ;;
    esac
}
pm_azure_prune_schedules "$schedules"
grep -Fq 'resource delete --resource-group cowpie-prd-rg --resource-type Microsoft.Logic/workflows --name cowpie-prd-schedule-retired' "${WORK}/az.txt" \
    || fail "the retired schedule wasn't removed"
! grep -q 'delete.*Microsoft.Logic/workflows --name cowpie-prd-schedule-mint-sync' "${WORK}/az.txt" || fail "a current schedule was removed"
grep -Fq 'resource delete --resource-group cowpie-prd-rg --resource-type Microsoft.App/containerApps --name cowpie-prd-nft-studio-scheduler' "${WORK}/az.txt" \
    || fail "the scheduler Container App wasn't removed"
grep -Fq "portmason-stack" "${WORK}/az.txt" || fail "pruning didn't limit itself to this stack's schedules"

printf 'PASS: Azure runs Compose schedules as Logic Apps, never a scheduler container\n'
