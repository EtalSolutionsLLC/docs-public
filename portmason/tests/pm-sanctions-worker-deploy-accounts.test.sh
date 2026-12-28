#!/usr/bin/env bash
set -euo pipefail

# pm-deploy-sanctions-worker-cloudflare covers every Cloudflare account in one run: each
# CLOUDFLARE_ABUSE_TOKEN_<ACCOUNT> deploys the Worker to the named zones in its own account, every
# route fails closed, and a named zone that no token's account holds fails the run.
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT

. "$(dirname -- "${BASH_SOURCE[0]}")/support/definitions.sh"
pm_test_load_definitions "$root/pm-deploy-sanctions-worker-cloudflare"

logs="$tmp/logs"
log() { printf '%s\n' "$*" >>"$logs"; }
die() { printf 'DIE: %s\n' "$1" >>"$logs"; exit "${2:-1}"; }  # as Portmason's: the run stops
# Each Wrangler deploy is recorded with the account and token it ran with.
pm_wrangler() { jq -c --arg account "$CLOUDFLARE_ACCOUNT_ID" --arg token "$CLOUDFLARE_API_TOKEN" \
    '{account: $account, token: $token, zones: ([.routes[].zone_name] | unique), vars}' wrangler.json >>"$tmp/deploys"; }
# A fake Cloudflare: token-cowpie sees acct-cowpie (bsttm.com), token-etal sees acct-etal (solutionsetal.com).
pm_cloudflare_account_id() { printf -v "$1" '%s' "acct-${2#token-}"; }
pm_sanctions_routes_api() {
    local method="$1" path="$2" zone_id
    case "$method $path" in
        "GET /zones?name=bsttm.com") printf '{"result":[{"id":"z-bsttm","account":{"id":"acct-cowpie"}}]}\n' ;;
        "GET /zones?name=solutionsetal.com") printf '{"result":[{"id":"z-etal","account":{"id":"acct-etal"}}]}\n' ;;
        "GET /zones?name="*) printf '{"result":[]}\n' ;;
        "GET /zones/"*"/workers/routes")
            zone_id="${path#/zones/}"; zone_id="${zone_id%%/*}"
            case "$zone_id" in z-bsttm) zone=bsttm.com ;; z-etal) zone=solutionsetal.com ;; esac
            printf '{"result":[{"id":"%s-1","pattern":"%s/*","script":"sanctions-gate"},{"id":"%s-2","pattern":"*.%s/*","script":"sanctions-gate"}]}\n' \
                "$zone_id" "$zone" "$zone_id" "$zone" ;;
        "PUT /zones/"*"/workers/routes/"*) printf '%s %s\n' "$CLOUDFLARE_API_TOKEN" "$path" >>"$tmp/puts" ;;
        *) printf 'unexpected call: %s %s\n' "$method" "$path" >&2; return 1 ;;
    esac
}

export SANCTIONS_WORKER_NAME=sanctions-gate SANCTIONED_COUNTRIES=CU,IR SANCTIONED_REGIONS=UA-43
export CLOUDFLARE_ABUSE_TOKEN_COWPIE=token-cowpie CLOUDFLARE_ABUSE_TOKEN_ETAL=token-etal CLOUDFLARE_ABUSE_TOKEN_EMPTY=
export SANCTIONS_WORKER_ZONES='solutionsetal.com, bsttm.com'

( main )
jq -s -e 'map({account, token, zones}) == [
    {account: "acct-cowpie", token: "token-cowpie", zones: ["bsttm.com"]},
    {account: "acct-etal", token: "token-etal", zones: ["solutionsetal.com"]}]' "$tmp/deploys" >/dev/null \
    || { echo 'FAIL: each account should deploy only its own zones, with its own token' >&2; cat "$tmp/deploys" >&2; exit 1; }
jq -s -e 'all(.vars.SANCTIONED_COUNTRIES == "CU,IR" and .vars.SANCTIONED_REGIONS == "UA-43")' "$tmp/deploys" >/dev/null
grep -Fxq 'token-cowpie /zones/z-bsttm/workers/routes/z-bsttm-1' "$tmp/puts"
grep -Fxq 'token-etal /zones/z-etal/workers/routes/z-etal-2' "$tmp/puts"
[[ "$(wc -l <"$tmp/puts")" -eq 4 ]] || { echo 'FAIL: all four routes should be set to fail closed' >&2; exit 1; }
grep -Fq 'Sanctions Worker deployed on every named zone' "$logs"

# A named zone in no token's account fails the run.
: >"$tmp/deploys"
export SANCTIONS_WORKER_ZONES='bsttm.com, unknown.example'
if ( main ) 2>/dev/null; then echo 'FAIL: a zone no account holds should fail the run' >&2; exit 1; fi
grep -Fq "DIE: No token's Cloudflare account holds: unknown.example" "$logs"

# No token at all: nothing is deployed.
: >"$tmp/deploys"
unset CLOUDFLARE_ABUSE_TOKEN_COWPIE CLOUDFLARE_ABUSE_TOKEN_ETAL
if ( main ) 2>/dev/null; then echo 'FAIL: deployed without a token' >&2; exit 1; fi
grep -Fq 'DIE: Set a CLOUDFLARE_ABUSE_TOKEN_<ACCOUNT>' "$logs"
[[ ! -s "$tmp/deploys" ]]

echo 'PASS: the sanctions Worker deploys to every account with its own token'
