# A Debian dev guest: the dev stage's stand-in for the lab's Debian machines and guests (the Proxmox machines, pdm).
# Run privileged; systemd is PID 1. test/fixtures/DebianGuests.ts starts it, signs its host key and installs the user
# CA; until then sshd presents no certificate and accepts no login.
FROM debian:trixie@sha256:3cda3ca472ce45507a5109c6a3907093e24d9ae67d55954c9a07a45665dafba2

# Keep what apt downloads: the stage network is internal, so the guest installs from this cache.
RUN rm -f /etc/apt/apt.conf.d/docker-clean \
 && apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends systemd systemd-sysv dbus \
    openssh-server ca-certificates \
 # Only an ed25519 host key, made at first boot so every guest has its own.
 && rm -f /etc/ssh/ssh_host_* /etc/ssh/sshd_config.d/* \
 && systemctl mask getty@tty1.service console-getty.service systemd-logind.service systemd-modules-load.service \
 # The image's policy-rc.d keeps packages from starting their services; a guest has none.
 && rm -f /usr/sbin/policy-rc.d \
 # The root account has no password; "*" would keep sshd from logging anyone in as root.
 && usermod -p '' root \
 && apt-get clean

COPY sshd_config /etc/ssh/sshd_config
COPY ssh-host-key.service /etc/systemd/system/ssh-host-key.service
RUN systemctl enable ssh.service ssh-host-key.service

# The packages the tests install, downloaded with their dependencies: test/providers/Host (lighttpd, curl),
# test/Alerts (smartmontools, curl, zfs-zed from contrib), test/Tailscale (tailscale, from Tailscale's source) and
# test/Pdm (Proxmox Datacenter Manager, from Proxmox's source). Debian's own first, so a test without the other sources
# finds Debian's versions. The build's other sources go again; their lists stay, for the sources the guest's own setup
# writes.
RUN sed -i 's/^Components: main$/Components: main contrib/' /etc/apt/sources.list.d/debian.sources \
 && apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends --download-only \
    lighttpd smartmontools curl zfs-zed
# Proxmox's key (checksum from PDM's documentation), and Tailscale's (fingerprint 2596A99EAAB33821893C0A79458CA832957F5868, checksum taken on 2026-12-06).
ADD --chmod=644 --checksum=sha256:136673be77aba35dcce385b28737689ad64fd785a797e57897589aed08db6e45 \
    https://enterprise.proxmox.com/debian/proxmox-archive-keyring-trixie.gpg /usr/share/keyrings/build-proxmox.gpg
ADD --chmod=644 --checksum=sha256:3e03dacf222698c60b8e2f990b809ca1b3e104de127767864284e6c228f1fb39 \
    https://pkgs.tailscale.com/stable/debian/trixie.noarmor.gpg /usr/share/keyrings/build-tailscale.gpg
# One update for both: a later one would drop their lists.
RUN printf '%s\n' 'Types: deb' 'URIs: http://download.proxmox.com/debian/pdm' 'Suites: trixie' \
    'Components: pdm-no-subscription' 'Signed-By: /usr/share/keyrings/build-proxmox.gpg' \
    > /etc/apt/sources.list.d/build-proxmox.sources \
 && printf '%s\n' 'Types: deb' 'URIs: https://pkgs.tailscale.com/stable/debian' 'Suites: trixie' \
    'Components: main' 'Signed-By: /usr/share/keyrings/build-tailscale.gpg' \
    > /etc/apt/sources.list.d/build-tailscale.sources \
 && apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends --download-only \
    proxmox-datacenter-manager-container-meta tailscale \
 && rm /etc/apt/sources.list.d/build-*.sources /usr/share/keyrings/build-*.gpg

# Throwaway offline test guest only (never ships to the lab): skip per-file dpkg fsyncs and apt's multi-retry
# backoff against unreachable mirrors on the internal stage network.
RUN printf 'force-unsafe-io\n' > /etc/dpkg/dpkg.cfg.d/99-test-unsafe-io \
 && printf 'Acquire::Retries "0";\n' > /etc/apt/apt.conf.d/99-test-offline

STOPSIGNAL SIGRTMIN+3
ENTRYPOINT ["/sbin/init"]
