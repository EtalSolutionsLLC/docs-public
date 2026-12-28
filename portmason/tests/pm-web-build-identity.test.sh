#!/usr/bin/env bash
# Exercises pm_web_install_build_identity on fixtures: a Node site (pages, a 404 without <head>),
# a template site, a project with no site, idempotence, and asset sync.
set -euo pipefail
export PORTMASON_SHARE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
log() { :; }
die() { echo "DIE: $*" >&2; return 2; }
. "$PORTMASON_SHARE/pm-helpers-web"
t="$(mktemp -d)"; trap 'rm -rf "$t"' EXIT
fail() { echo "FAIL: $*"; exit 1; }

# Node site: index + policies get it; the 404 without <head> and partials are left alone.
mkdir -p "$t/node/public/policies" "$t/node/public/partials"
page='<!doctype html><html><head><title>x</title></head><body><main>x</main></body></html>'
echo "$page" > "$t/node/public/index.html"
echo "$page" > "$t/node/public/policies/terms.html"
echo '<main>not found</main></body></html>' > "$t/node/public/404.html"
echo "$page" > "$t/node/public/partials/header.html"
SITE_ROOT="$t/node/public" PROJECT_ROOT="$t/node" pm_web_install_build_identity --skip-materialize
SITE_ROOT="$t/node/public" PROJECT_ROOT="$t/node" pm_web_install_build_identity --skip-materialize
for f in index.html policies/terms.html; do
  for tag in data-pm-build-info-stylesheet data-pm-build-info-script 'data-pm-build-info-meta="build"' 'data-pm-build-info-meta="deploy"'; do
    [[ "$(grep -c "$tag" "$t/node/public/$f")" -eq 1 ]] || fail "$f should have $tag once"
  done
done
! grep -q data-pm-build-info "$t/node/public/404.html" || fail "404 without <head> was changed"
! grep -q data-pm-build-info "$t/node/public/partials/header.html" || fail "partial was changed"
cmp -s "$PORTMASON_SHARE/web/pm-build-info.js" "$t/node/public/assets/pm-build-info.js" || fail "js not installed"
cmp -s "$PORTMASON_SHARE/web/pm-build-info.css" "$t/node/public/assets/pm-build-info.css" || fail "css not installed"
echo stale > "$t/node/public/assets/pm-build-info.js"
SITE_ROOT="$t/node/public" PROJECT_ROOT="$t/node" pm_web_install_build_identity --skip-materialize
cmp -s "$PORTMASON_SHARE/web/pm-build-info.js" "$t/node/public/assets/pm-build-info.js" || fail "stale js not refreshed"

# Template site: only site.template.html (its pages are generated from it).
mkdir -p "$t/tpl/public"
echo "$page" > "$t/tpl/public/site.template.html"
echo "$page" > "$t/tpl/public/index.html"
SITE_ROOT="$t/tpl/public" pm_web_install_build_identity --skip-materialize
grep -q data-pm-build-info-script "$t/tpl/public/site.template.html" || fail "template not tagged"
! grep -q data-pm-build-info "$t/tpl/public/index.html" || fail "generated index was tagged"

# A project with no site (no index.html at its root): nothing copied, nothing changed.
mkdir -p "$t/worker/docs"
echo "$page" > "$t/worker/docs/notes.html"
SITE_ROOT="$t/worker" pm_web_install_build_identity
[[ ! -e "$t/worker/assets" && ! -e "$t/worker/build-info.json" ]] || fail "worker project was changed"
! grep -q data-pm-build-info "$t/worker/docs/notes.html" || fail "stray html was tagged"

# Materialize writes build-info.json through pm-version (stubbed).
mkdir -p "$t/bin"; printf '#!/usr/bin/env bash\n[[ "$1 $2 $3" == "build materialize --site-dir" ]] && echo "{\\"buildNumber\\":\\"7\\"}" > "$4/build-info.json"\n' > "$t/bin/pm-version"; chmod +x "$t/bin/pm-version"
PATH="$t/bin:$PATH" SITE_ROOT="$t/node/public" PROJECT_ROOT="$t/node" pm_web_install_build_identity
grep -q '"buildNumber":"7"' "$t/node/public/build-info.json" || fail "build-info.json not materialized"
echo "PASS: node site, template site, no-site project, idempotent, assets refreshed, metadata materialized"
