#!/usr/bin/env bash
# Copies the CrowdSec bouncer plugin for Traefik into images/traefik/plugins-local/, at the version that
# images/traefik/Dockerfile pins (CROWDSEC_PLUGIN_VERSION). Traefik runs it from there as a local plugin. Only what
# Traefik needs is copied (the plugin's manifest, its Go sources without tests, its vendored modules, its HTML pages,
# its licence); the commit it came from is written to VENDORED. Run it after changing the version; running it again
# changes nothing. Ported from infra-as-script's ops/scripts/vendor-traefik-plugin.sh.
# Usage: scripts/vendor-traefik-plugin.sh
set -euo pipefail
cd "$(dirname "$0")/.."

module=github.com/maxlerebourg/crowdsec-bouncer-traefik-plugin
version="$(sed -nE 's/^ARG CROWDSEC_PLUGIN_VERSION=(v[0-9][^ #]*).*$/\1/p' images/traefik/Dockerfile)"
[[ "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || {
  echo "No CROWDSEC_PLUGIN_VERSION in images/traefik/Dockerfile." >&2
  exit 1
}
dest="images/traefik/plugins-local/src/$module"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$version" "https://$module.git" "$tmp/src"
commit="$(git -C "$tmp/src" rev-parse HEAD)"

rm -rf "$dest"
mkdir -p "$dest"
(
  cd "$tmp/src"
  find . -path ./.git -prune -o -path ./examples -prune -o -path ./tests -prune -o -path ./.github -prune -o -type f \
    \( -name .traefik.yml -o -name go.mod -o -name go.sum -o -name LICENSE -o -name '*.html' \
    -o \( -name '*.go' ! -name '*_test.go' \) -o -path './vendor/*' \) -print0
) | (cd "$tmp/src" && xargs -0 cp --parents -t "$OLDPWD/$dest")
printf '%s %s %s\n' "$module" "$version" "$commit" >"$dest/VENDORED"
echo "Vendored $module $version ($commit) into $dest"
