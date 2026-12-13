# Traefik with the CrowdSec bouncer as a local plugin (src/Components/Traefik.ts). Traefik runs the plugin from the copy
# in plugins-local/, so it never downloads code at start, and what runs is what this repo's history shows. The copy is
# upstream's code at CROWDSEC_PLUGIN_VERSION: change the version here, then run scripts/vendor-traefik-plugin.sh,
# which replaces the copy to match; never edit it by hand. The build fails when the two disagree.
FROM docker.io/library/traefik:v3.8.2@sha256:2726607832a1f9475c4b011547ccc27bba3d29bca70841696e46fd3f3cdaf267

# renovate: datasource=github-tags depName=maxlerebourg/crowdsec-bouncer-traefik-plugin
ARG CROWDSEC_PLUGIN_VERSION=v1.8.4

COPY plugins-local /plugins-local
RUN grep -q " ${CROWDSEC_PLUGIN_VERSION} " /plugins-local/src/github.com/maxlerebourg/crowdsec-bouncer-traefik-plugin/VENDORED \
 || { echo "plugins-local is not ${CROWDSEC_PLUGIN_VERSION}: run scripts/vendor-traefik-plugin.sh" >&2; exit 1; }
