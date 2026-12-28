#!/usr/bin/env bash
# The AWS adapter's scheduled-task queue: pm-provision-aws deploys the platform stack (an SQS task
# queue with a short lease and a dead-letter queue, a Scheduler group and role) and records its
# outputs; pm-deploy-aws turns the Compose scheduler's SCHEDULE_* entries into EventBridge Scheduler
# schedules publishing { kind, task } to the queue, and records the worker's queue settings. Five-
# field crons become EventBridge cron expressions. A fake aws CLI answers like CloudFormation does.
set -euo pipefail
TEST_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
PORTMASON_SHARE="$(cd -- "${TEST_DIR}/.." && pwd -P)"
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

for script in pm-helpers-aws pm-provision-aws pm-deploy-aws; do
    bash -n "${PORTMASON_SHARE}/${script}"
    [[ -x "${PORTMASON_SHARE}/${script}" ]] || fail "$script is not executable"
    # pm-setup is the entry point: every adapter script loads Portmason the same way.
    [[ "$(sed -n 4,5p "${PORTMASON_SHARE}/${script}")" == ': "${PORTMASON_SHARE:=$(cd -- "$(dirname -- "${BASH_SOURCE[0]:-${0:-}}")" && pwd -P)}"
. "${PORTMASON_SHARE}/pm-helpers" "$@"' ]] || fail "$script doesn't start like the other adapter scripts"
done
grep -Fq 'pm_provision_runtime_platform()' "${PORTMASON_SHARE}/pm-provision-aws"
grep -Fq 'pm_deploy_runtime_platform()' "${PORTMASON_SHARE}/pm-deploy-aws"

platform="${PORTMASON_SHARE}/share/aws/platform.json"
jq -e '.Resources.TaskQueue.Properties.VisibilityTimeout == {Ref: "LeaseSeconds"}
    and .Parameters.LeaseSeconds.Default == 60
    and .Resources.TaskQueue.Properties.RedrivePolicy.maxReceiveCount == {Ref: "MaxAttempts"}
    and .Resources.TaskQueue.Properties.ReceiveMessageWaitTimeSeconds == 20
    and .Resources.SchedulerRole.Properties.AssumeRolePolicyDocument.Statement[0].Principal.Service == "scheduler.amazonaws.com"
    and .Resources.SchedulerRole.Properties.Policies[0].PolicyDocument.Statement[0].Action == "sqs:SendMessage"
    and (.Outputs | has("QueueUrl") and has("QueueArn") and has("SchedulerRoleArn") and has("ScheduleGroupName"))' "$platform" >/dev/null \
    || fail "the platform template lacks the queue, its lease, the dead-letter limit or the scheduler role"

# ---- the helpers, without the rest of Portmason ---------------------------------------------
die() { printf 'die: %s\n' "$*" >&2; return 1; }
log() { printf '%s\n' "$*" >> "${WORK}/log.txt"; }
have() { command -v "$1" >/dev/null; }
env_init_set() { printf -v "$1" '%s' "${2-}"; export "$1"; }
pm_compose_load_model() { :; }
for fn in pm_bool_enabled pm_slug; do
    eval "$(sed -n "/^${fn}() {/,/^}/p" "${PORTMASON_SHARE}/pm-helpers-base")"
done
# Every adapter names resources for a service's stable key (pm-helpers-db).
eval "$(sed -n "/^pm_compose_resource_key() {/,/^}/p" "${PORTMASON_SHARE}/pm-helpers-db")"
eval "$(sed -n '/^declare -g PM_QUEUE_MAX_ATTEMPTS/p' "${PORTMASON_SHARE}/pm-helpers-base")"
eval "$(sed -n '/^pm_compose_queue_worker_service() {/,/^}/p' "${PORTMASON_SHARE}/pm-helpers-db")"
for fn in pm_cloud_cli resource_name pm_platform_defaults pm_schedule_expression pm_schedules_template pm_deploy_stack pm_stack_outputs; do
    body="$(sed -n "/^${fn}() {/,/^}/p" "${PORTMASON_SHARE}/pm-helpers-aws")"
    [[ -n "$body" ]] || fail "pm-helpers-aws has no ${fn}"
    eval "$body"
done
# Provider-neutral names: the loader picks the adapter, so no AWS function says "aws".
! grep -nE '^[a-z_]*aws[a-z_]*\(\)' "${PORTMASON_SHARE}/pm-helpers-aws" "${PORTMASON_SHARE}/pm-provision-aws" "${PORTMASON_SHARE}/pm-deploy-aws" \
    || fail "an AWS adapter function has the provider in its name"
for fn in pm_persist_platform_outputs pm_provision_runtime_platform; do
    eval "$(sed -n "/^${fn}() {/,/^}/p" "${PORTMASON_SHARE}/pm-provision-aws")"
done
for fn in pm_record_queue_env pm_deploy_runtime_platform; do
    eval "$(sed -n "/^${fn}() {/,/^}/p" "${PORTMASON_SHARE}/pm-deploy-aws")"
done

cron() { local out; pm_schedule_expression out "$1" && printf '%s' "$out"; }
[[ "$(cron '*/5 * * * *')" == 'cron(0/5 * * * ? *)' ]] || fail "every five minutes: $(cron '*/5 * * * *')"
[[ "$(cron '23 */6 * * *')" == 'cron(23 0/6 * * ? *)' ]] || fail "every six hours"
[[ "$(cron '0 9 * * 1-5')" == 'cron(0 9 ? * MON-FRI *)' ]] || fail "weekdays: $(cron '0 9 * * 1-5')"
[[ "$(cron '0 0 * * 0,7')" == 'cron(0 0 ? * SUN,SUN *)' ]] || fail "Sunday as 0 and 7"
[[ "$(cron '30 2 1 * *')" == 'cron(30 2 1 * ? *)' ]] || fail "monthly"
[[ "$(cron '@daily')" == 'cron(0 0 * * ? *)' ]] || fail "@daily"
[[ "$(cron '0 0 * * sat')" == 'cron(0 0 ? * SAT *)' ]] || fail "named day"
! cron '0 0 1 * 1' 2>/dev/null || fail "both day fields restricted can't be expressed"
! cron '0 0 * * */2' 2>/dev/null || fail "steps in the weekday field"
! cron 'every day' 2>/dev/null || fail "not a cron"

# ---- provision and deploy against a fake aws CLI ---------------------------------------------
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/bin"
cat > "$WORK/bin/aws" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$AWS_CALLS"
args=" $* "
case "$args" in
    *" cloudformation validate-template "*) echo '{}' ;;
    *" cloudformation deploy "*) [[ -f "$AWS_STATE/nochange" ]] && { echo "No changes to deploy. Stack is up to date"; exit 255; }; echo "Waiting for changeset to be created.." ;;
    *" cloudformation list-change-sets "*) echo '"arn:aws:cloudformation:us-west-2:111:changeSet/cs-1"' ;;
    *" cloudformation describe-change-set "*) echo '[["Add","TaskQueue","AWS::SQS::Queue"],["Add","SchedulerRole","AWS::IAM::Role"]]' ;;
    *"Stacks[0].StackStatus"*) echo '"REVIEW_IN_PROGRESS"' ;;
    *"Stacks[0].Outputs"*) echo '[{"OutputKey":"QueueUrl","OutputValue":"https://sqs.us-west-2.amazonaws.com/111/nft-studio-dev-worker"},
        {"OutputKey":"QueueArn","OutputValue":"arn:aws:sqs:us-west-2:111:nft-studio-dev-worker"},
        {"OutputKey":"DeadLetterQueueArn","OutputValue":"arn:aws:sqs:us-west-2:111:nft-studio-dev-worker-dead-letter"},
        {"OutputKey":"SchedulerRoleArn","OutputValue":"arn:aws:iam::111:role/scheduler"},
        {"OutputKey":"ScheduleGroupName","OutputValue":"nft-studio-dev"}]' ;;
    *" cloudformation execute-change-set "*) echo '{}' ;;
    *" cloudformation wait "*) : ;;
    *) echo "unexpected aws call: $*" >&2; exit 1 ;;
esac
FAKE
chmod +x "$WORK/bin/aws"
export PATH="$WORK/bin:$PATH" AWS_CALLS="$WORK/calls.txt" AWS_STATE="$WORK"
: > "$AWS_CALLS"

STACK=nft-studio-dev ADAPTER_CODE=aws AWS_REGION=us-west-2 SCRIPT_DIR="$WORK"
PROJECT_SERVICES='[
  {"service":"queue","role":"queue","queue_publish":"","queue_consume":""},
  {"service":"worker","role":"worker","queue_publish":"","queue_consume":"queue"},
  {"service":"scheduler","role":"scheduler","queue_publish":"queue","queue_consume":"","schedule_timezone":"America/Denver",
   "schedules":[{"name":"mint-sync","cron":"*/5 * * * *"},{"name":"db-backup","cron":"*/15 * * * *"}]},
  {"service":"web","role":"web","queue_publish":"queue","queue_consume":""}
]'

pm_provision_runtime_platform
grep -q 'cloudformation deploy --stack-name nft-studio-dev-platform .*--no-execute-changeset --parameter-overrides QueueName=nft-studio-dev-worker ScheduleGroupName=nft-studio-dev LeaseSeconds=60 MaxAttempts=5' "$AWS_CALLS" \
    || fail "the platform stack wasn't prepared with the queue, its 60-second lease and 5 attempts: $(cat "$AWS_CALLS")"
grep -q 'cloudformation execute-change-set --change-set-name arn:aws:cloudformation:us-west-2:111:changeSet/cs-1' "$AWS_CALLS" || fail "the change set wasn't executed"
grep -q 'cloudformation wait stack-create-complete --stack-name nft-studio-dev-platform' "$AWS_CALLS" || fail "a new stack wasn't waited for"
grep -q 'Add TaskQueue (AWS::SQS::Queue)' "$WORK/log.txt" || fail "the preview didn't list the changes"
[[ "$AWS_QUEUE_URL" == https://sqs.us-west-2.amazonaws.com/111/nft-studio-dev-worker && "$AWS_SCHEDULER_ROLE_ARN" == arn:aws:iam::111:role/scheduler ]] \
    || fail "the platform outputs weren't recorded"

: > "$AWS_CALLS"
pm_deploy_runtime_platform
schedules="$WORK/.portmason/aws/schedules.json"
jq -e --arg queue arn:aws:sqs:us-west-2:111:nft-studio-dev-worker '
    (.Resources | length) == 2
    and ([.Resources[].Properties] | map(select(.Name == "scheduler-mint-sync"))[0]
        | .ScheduleExpression == "cron(0/5 * * * ? *)" and .ScheduleExpressionTimezone == "America/Denver"
          and .GroupName == "nft-studio-dev" and .Target.Arn == $queue and .Target.RoleArn == "arn:aws:iam::111:role/scheduler"
          and (.Target.Input | fromjson) == {kind: "scheduled", task: "mint-sync"} and .FlexibleTimeWindow.Mode == "OFF")
    and ([.Resources | keys[] | test("^[A-Za-z0-9]+$")] | all)' "$schedules" >/dev/null \
    || fail "the schedules template is wrong: $(cat "$schedules")"
grep -q 'cloudformation deploy --stack-name nft-studio-dev-schedules' "$AWS_CALLS" || fail "the schedules stack wasn't deployed"
[[ "$PM_QUEUE_PROVIDER" == sqs && "$PM_QUEUE_URL" == "$AWS_QUEUE_URL" && "$PM_QUEUE_REGION" == us-west-2 && "$PM_QUEUE_LEASE_SECONDS" == 60 ]] \
    || fail "the worker's queue settings weren't recorded"

# An unchanged stack is left alone.
touch "$WORK/nochange"; : > "$AWS_CALLS"
pm_deploy_stack nft-studio-dev-schedules "$schedules"
! grep -q 'execute-change-set' "$AWS_CALLS" || fail "an unchanged stack was executed"
grep -q 'already up to date' "$WORK/log.txt" || fail "an unchanged stack wasn't reported"

# Without a queue worker there's nothing to provision.
: > "$AWS_CALLS"
PROJECT_SERVICES='[{"service":"web","role":"web","queue_publish":"","queue_consume":""}]' pm_provision_runtime_platform
[[ ! -s "$AWS_CALLS" ]] || fail "AWS was called for a stack without a queue worker"

printf 'ok: AWS adapter provisions the task queue and deploys schedules to it\n'
