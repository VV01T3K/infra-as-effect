# Caching package mirror for the check stage (test/fixtures/ProxmoxVe.ts): Squid with a strict host/port allowlist
# for Debian, Proxmox and Alpine repositories (plus CONNECT only to pkgs.tailscale.com:443) and a bounded disk cache.
FROM alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf

RUN apk add --no-cache squid=7.6-r0

COPY squid.conf /etc/squid/squid.conf
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

EXPOSE 3128 3129
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
