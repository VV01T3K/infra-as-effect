# The check stage: Proxmox VE in a QEMU VM with KVM, so this computer needs no QEMU of its own.
# `check-pve build` installs it once into the cache volume; `check-pve resume` resumes its memory snapshot.

# The guests' templates: Proxmox's own (infra-as-script's `lxc_templates` pins them, sha512 there), pointed at the
# check-stage caching package mirror (QEMU guestfwd at 10.0.2.250:3128 for apt, 10.0.2.250:3129 for Alpine apk). Every
# package installs through Squid with zero DNS lookups inside the VM while keeping `restrict=on` and full repository
# signature verification.
FROM alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS alpine-template
ADD --checksum=sha256:159becb595d518c2defabfb4e57d2bdbab792faea539a40a6c5f6c057f900df9 \
  http://download.proxmox.com/images/system/alpine-3.24-default_20261105_amd64.tar.xz /tmp/template.tar.xz
RUN apk add --no-cache xz \
 && mkdir /rootfs \
 && tar -xJpf /tmp/template.tar.xz --numeric-owner -C /rootfs \
 && printf '%s\n' \
    'http://10.0.2.250:3129/alpine/v3.24/main' \
    'http://10.0.2.250:3129/alpine/v3.24/community' \
    > /rootfs/etc/apk/repositories \
 && tar -cJf /alpine.tar.xz --numeric-owner -C /rootfs .

FROM debian:trixie-20261218-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS debian-template
RUN apt-get update \
  && apt-get install -y --no-install-recommends zstd \
  && rm -rf /var/lib/apt/lists/*
ADD --checksum=sha256:1a5e43d088b430a1fca0531a2283ae2949ff0b40d383d0836d4a309e192b3244 \
  http://download.proxmox.com/images/system/debian-13-standard_13.6-1_amd64.tar.zst /tmp/template.tar.zst
RUN mkdir /rootfs \
 && zstd -dc /tmp/template.tar.zst | tar -xpf - --numeric-owner -C /rootfs \
 && printf '%s\n' \
    'Acquire::http::Proxy "http://10.0.2.250:3128";' \
    'Acquire::https::Proxy "http://10.0.2.250:3128";' \
    > /rootfs/etc/apt/apt.conf.d/99-check-proxy \
 && tar -cpf - --numeric-owner -C /rootfs . | zstd -q -T0 -o /debian.tar.zst

FROM debian:trixie-20261218-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS listen
RUN apt-get update \
  && apt-get install -y --no-install-recommends gcc libc6-dev \
  && rm -rf /var/lib/apt/lists/*
COPY listen.c /
RUN gcc -shared -fPIC -Wall -Werror -o /listen.so /listen.c

FROM debian:trixie-20261218-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979

# QEMU, the tools that prepare the automated-installation ISO, and what the script talks to them with.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates curl jq openssh-client openssl qemu-system-x86 qemu-utils socat xorriso \
  && rm -rf /var/lib/apt/lists/*

# Proxmox's tool that bakes the answer file and the first-boot script into the ISO.
ADD --checksum=sha256:a91754a17d10b41d07ff6bcc067fd4a3122f91bf8dcea3e74161eba73b638488 \
  https://download.proxmox.com/debian/pve/dists/trixie/pve-no-subscription/binary-amd64/proxmox-auto-install-assistant_9.2.14_amd64.deb \
  /tmp/assistant.deb
RUN apt-get update \
  && apt-get install -y --no-install-recommends /tmp/assistant.deb \
  && rm -rf /var/lib/apt/lists/* /tmp/assistant.deb

COPY --from=alpine-template /alpine.tar.xz /usr/local/share/check-pve/templates/alpine-3.24-check_20261105_amd64.tar.xz
COPY --from=debian-template /debian.tar.zst /usr/local/share/check-pve/templates/debian-13-check_13.6-1_amd64.tar.zst
COPY answer.toml first-boot.sh /usr/local/share/check-pve/
COPY --from=listen /listen.so /usr/local/lib/check-pve/listen.so

# The ISO to install (test/fixtures/ProxmoxVe.ts passes infra-as-script's pin). Written into a layer: the stage keys
# its cache on the image's layers, so a new pin installs again.
ARG PVE_ISO_FILE
ARG PVE_ISO_SHA256
RUN printf 'PVE_ISO_FILE=%s\nPVE_ISO_SHA256=%s\n' "$PVE_ISO_FILE" "$PVE_ISO_SHA256" \
  >/usr/local/share/check-pve/iso.env
COPY check-pve /usr/local/bin/check-pve
ENTRYPOINT ["/usr/local/bin/check-pve"]
