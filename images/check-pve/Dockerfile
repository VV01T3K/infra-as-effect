# The check stage: Proxmox VE in a QEMU VM with KVM, so this computer needs no QEMU of its own.
# `check-pve build` installs it once into the cache volume; `check-pve resume` resumes its memory snapshot.

# The guests' templates: Proxmox's own (infra-as-script's `lxc_templates` pins them, sha512 there), each with the
# packages the lab installs in its package cache, since the VM has no way out. A package installs from the cache with
# the index the build saw; nothing else in the template changes.
FROM alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS alpine-template
ADD --checksum=sha256:159becb595d518c2defabfb4e57d2bdbab792faea539a40a6c5f6c057f900df9 \
  http://download.proxmox.com/images/system/alpine-3.24-default_20261105_amd64.tar.xz /tmp/template.tar.xz
# What the template's own apk downloads to add them, its world and keys as they are: sshd (guest SSH), Docker (every
# Docker host), Samba, curl. In apk's cache, which the guest's apk finds through /etc/apk/cache (named here: apk
# would follow the link out of the template).
RUN apk add --no-cache xz \
 && mkdir /rootfs \
 && tar -xJpf /tmp/template.tar.xz --numeric-owner -C /rootfs \
 && mkdir -p /rootfs/var/cache/apk \
 && ln -s /var/cache/apk /rootfs/etc/apk/cache \
 && apk --root /rootfs --cache-dir /rootfs/var/cache/apk update \
 && apk --root /rootfs --cache-dir /rootfs/var/cache/apk cache --add-dependencies download \
    openssh-server docker samba curl \
 && tar -cJf /alpine.tar.xz --numeric-owner -C /rootfs .

FROM debian:trixie-20261104-slim AS debian-template
RUN apt-get update \
  && apt-get install -y --no-install-recommends zstd \
  && rm -rf /var/lib/apt/lists/*
ADD --checksum=sha256:1a5e43d088b430a1fca0531a2283ae2949ff0b40d383d0836d4a309e192b3244 \
  http://download.proxmox.com/images/system/debian-13-standard_13.6-1_amd64.tar.zst /tmp/template.tar.zst
# Proxmox's key (checksum from PDM's documentation) and Tailscale's (fingerprint 2596A99EAAB33821893C0A79458CA832957F5868),
# as images/dev-guest-debian has them.
ADD --chmod=644 --checksum=sha256:136673be77aba35dcce385b28737689ad64fd785a797e57897589aed08db6e45 \
  https://enterprise.proxmox.com/debian/proxmox-archive-keyring-trixie.gpg /tmp/build-proxmox.gpg
ADD --chmod=644 --checksum=sha256:3e03dacf222698c60b8e2f990b809ca1b3e104de127767864284e6c228f1fb39 \
  https://pkgs.tailscale.com/stable/debian/trixie.noarmor.gpg /tmp/build-tailscale.gpg
# The template's apt, in it, downloads Debian's packages first, so a guest without the other sources finds Debian's
# versions (Proxmox's source has its own smartmontools), then what PDM and Tailscale need with their sources added as
# the lab adds them. The sources go again; their lists stay, for the sources the guest's own setup writes, and apt
# keeps lists it can't refresh.
RUN mkdir /rootfs \
 && zstd -dc /tmp/template.tar.zst | tar -xpf - --numeric-owner -C /rootfs \
 && cp /rootfs/etc/resolv.conf /tmp/resolv.conf \
 && cp /etc/resolv.conf /rootfs/etc/resolv.conf \
 && chroot /rootfs apt-get update \
 && chroot /rootfs env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends --download-only \
    curl smartmontools \
 && cp /tmp/build-proxmox.gpg /tmp/build-tailscale.gpg /rootfs/usr/share/keyrings/ \
 && printf '%s\n' 'Types: deb' 'URIs: http://download.proxmox.com/debian/pdm' 'Suites: trixie' \
    'Components: pdm-no-subscription' 'Signed-By: /usr/share/keyrings/build-proxmox.gpg' \
    > /rootfs/etc/apt/sources.list.d/build-proxmox.sources \
 && printf '%s\n' 'Types: deb' 'URIs: https://pkgs.tailscale.com/stable/debian' 'Suites: trixie' \
    'Components: main' 'Signed-By: /usr/share/keyrings/build-tailscale.gpg' \
    > /rootfs/etc/apt/sources.list.d/build-tailscale.sources \
 && chroot /rootfs apt-get update \
 && chroot /rootfs env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends --download-only \
    proxmox-datacenter-manager-container-meta tailscale \
 && rm /rootfs/etc/apt/sources.list.d/build-*.sources /rootfs/usr/share/keyrings/build-*.gpg \
 && cp /tmp/resolv.conf /rootfs/etc/resolv.conf \
 && tar -cpf - --numeric-owner -C /rootfs . | zstd -q -T0 -o /debian.tar.zst

FROM debian:trixie-20261104-slim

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

# The ISO to install (test/fixtures/ProxmoxVe.ts passes infra-as-script's pin). Written into a layer: the stage keys
# its cache on the image's layers, so a new pin installs again.
ARG PVE_ISO_FILE
ARG PVE_ISO_SHA256
RUN printf 'PVE_ISO_FILE=%s\nPVE_ISO_SHA256=%s\n' "$PVE_ISO_FILE" "$PVE_ISO_SHA256" \
  >/usr/local/share/check-pve/iso.env
COPY check-pve /usr/local/bin/check-pve
ENTRYPOINT ["/usr/local/bin/check-pve"]
