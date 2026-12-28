#!/bin/sh
# The scheduler container's entrypoint: turns every SCHEDULE_<NAME>="<cron>|<command>"
# variable into a crontab line and runs it with supercronic. On GCP, Portmason turns the same
# variables into Cloud Scheduler jobs instead, and this container is not deployed.
set -eu

schedule_file="${TMPDIR:-/tmp}/portmason-schedules.crontab"

env | LC_ALL=C sort | while IFS='=' read -r key value; do
  case "$key" in
    SCHEDULE_*)
      cron="${value%%|*}"
      command="${value#*|}"
      [ "$cron" != "$value" ] || { echo "Invalid schedule (expected cron|command): $key" >&2; exit 1; }
      printf '%s %s\n' "$cron" "$command"
      ;;
  esac
done > "$schedule_file"

[ -s "$schedule_file" ] || { echo "No SCHEDULE_* variables are set" >&2; exit 1; }

exec supercronic "$schedule_file"
