#!/usr/bin/env bash
set -euo pipefail

source_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
temp_root="$(mktemp -d)"
trap 'rm -rf -- "$temp_root"' EXIT
# .env.generated is SOPS-encrypted: a single-use age key encrypts it, and the checks read it decrypted.
age-keygen -o "$temp_root/age-key.txt" 2>/dev/null
export SOPS_AGE_KEY_FILE="$temp_root/age-key.txt"
SOPS_AGE_RECIPIENTS="$(age-keygen -y "$SOPS_AGE_KEY_FILE")"
export SOPS_AGE_RECIPIENTS

make_project() {
    local name="$1"
    local deploy_env="$2"
    local host="$3"
    local project="$temp_root/$name"

    mkdir -p "$project/site"
    git -C "$project" init -q
    cat > "$project/.env" <<ENV
APP_SLUG=reviewnudge
DEPLOY_ENV=$deploy_env
RUNTIME_ADAPTER_CODE=bash-env
STACK=reviewnudge${deploy_env:+-$deploy_env}
LOCAL_DOMAIN=etal.solutions
APP_HOST=$host
APP_BASE_URL=https://$host
APP_URL=https://$host
URI_SCHEME=https:
WP_SITE_URL=https://$host
PROJECT_ID=reviewnudge-test-074
DEPLOYMENT_ID=reviewnudge-test-074
ENV

    printf '%s' "$project"
}

prd_project="$(make_project prd prd industries.reviewnudge.etal.solutions)"
(
    cd "$prd_project"
    export PORTMASON_SHARE="$source_root"
    export ENV_FILE="$prd_project/.env"
    export SITE_DIR="$prd_project/site"
    # shellcheck source=/dev/null
    . "$source_root/pm-helpers"

    [[ "$STACK" == "reviewnudge-prd" ]]
    [[ "$APP_HOST" == "industries.reviewnudge.etal.solutions" ]]
    [[ "$APP_URL" == "https://industries.reviewnudge.etal.solutions" ]]
    [[ "$APP_BASE_URL" == "https://industries.reviewnudge.etal.solutions" ]]
    [[ "$WP_SITE_URL" == "https://industries.reviewnudge.etal.solutions" ]]

    "$source_root/pm-generate-config"


    python3 "$source_root/pm-secret.py" sops decrypt --stdout -- .env.generated > generated.plain
    grep -Fxq 'STACK=reviewnudge-prd' generated.plain
    grep -Fxq 'APP_HOST=industries.reviewnudge.etal.solutions' generated.plain
    grep -Fxq 'APP_URL=https://industries.reviewnudge.etal.solutions' generated.plain
    grep -Fxq 'APP_BASE_URL=https://industries.reviewnudge.etal.solutions' generated.plain
    grep -Fxq 'WP_SITE_URL=https://industries.reviewnudge.etal.solutions' generated.plain
    python3 "$source_root/pm-secret.py" sops decrypt --stdout -- site/config.public.json > public.plain.json
    python3 - <<'PY'
import json
from pathlib import Path
payload = json.loads(Path('public.plain.json').read_text())
assert payload['APP_URL'] == 'https://industries.reviewnudge.etal.solutions'
assert payload['APP_HOST'] == 'industries.reviewnudge.etal.solutions'
assert set(payload) == {'APP_URL', 'APP_HOST'}
PY

    export PUBLIC_BROWSER_CONFIG_KEYS='STACK APP_HOST APP_URL APP_BASE_URL WP_SITE_URL'
    export PUBLIC_BROWSER_CONFIG_PATH="$prd_project/site/config.public.json"
    "$source_root/pm-generate-config"
    python3 "$source_root/pm-secret.py" sops decrypt --stdout -- .env.generated > generated.plain
    python3 "$source_root/pm-secret.py" sops decrypt --stdout -- site/config.public.json > public.plain.json
    python3 - <<'PY'
import json
from pathlib import Path
payload = json.loads(Path('public.plain.json').read_text())
assert payload['STACK'] == 'reviewnudge-prd'
assert payload['APP_HOST'] == 'industries.reviewnudge.etal.solutions'
assert payload['APP_URL'] == 'https://industries.reviewnudge.etal.solutions'
assert payload['APP_BASE_URL'] == 'https://industries.reviewnudge.etal.solutions'
assert payload['WP_SITE_URL'] == 'https://industries.reviewnudge.etal.solutions'
PY
)

qas_project="$(make_project qas qas reviewnudge-qas.etal.solutions)"
(
    cd "$qas_project"
    export PORTMASON_SHARE="$source_root"
    export ENV_FILE="$qas_project/.env"
    export SITE_DIR="$qas_project/site"
    # shellcheck source=/dev/null
    . "$source_root/pm-helpers"

    [[ "$STACK" == "reviewnudge-qas" ]]
    [[ "$APP_HOST" == "reviewnudge-qas.etal.solutions" ]]
    [[ "$APP_URL" == "https://reviewnudge-qas.etal.solutions" ]]
)

printf 'PASS: configured production public host remains authoritative\n'
