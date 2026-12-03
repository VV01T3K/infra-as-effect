# The check stage: Proxmox VE in a QEMU VM with KVM, so this computer needs no QEMU of its own.
# `check-pve build` installs it once into the cache volume; `check-pve resume` resumes its memory snapshot.
FROM debian:trixie-20261104-slim

# QEMU, the tools that prepare the automated-installation ISO, and what the script talks to them with.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates curl jq openssl qemu-system-x86 qemu-utils socat xorriso \
  && rm -rf /var/lib/apt/lists/*

# Proxmox's tool that bakes the answer file and the first-boot script into the ISO.
ADD --checksum=sha256:a91754a17d10b41d07ff6bcc067fd4a3122f91bf8dcea3e74161eba73b638488 \
  https://download.proxmox.com/debian/pve/dists/trixie/pve-no-subscription/binary-amd64/proxmox-auto-install-assistant_9.2.14_amd64.deb \
  /tmp/assistant.deb
RUN apt-get update \
  && apt-get install -y --no-install-recommends /tmp/assistant.deb \
  && rm -rf /var/lib/apt/lists/* /tmp/assistant.deb

COPY answer.toml first-boot.sh /usr/local/share/check-pve/

# The ISO to install (src/Stages/Check.ts passes infra-as-script's pin). Written into a layer: the stage keys its
# cache on the image's layers, so a new pin installs again.
ARG PVE_ISO_FILE
ARG PVE_ISO_SHA256
RUN printf 'PVE_ISO_FILE=%s\nPVE_ISO_SHA256=%s\n' "$PVE_ISO_FILE" "$PVE_ISO_SHA256" \
  >/usr/local/share/check-pve/iso.env
COPY check-pve /usr/local/bin/check-pve
ENTRYPOINT ["/usr/local/bin/check-pve"]
