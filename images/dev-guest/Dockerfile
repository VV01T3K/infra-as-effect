# A dev guest: the dev stage's stand-in for a lab guest (docs/plan.md, "Stages").
# Run privileged, with a volume on /var/lib/docker. test/fixtures/DevGuests.ts starts it, signs its host key and installs
# the user CA; until then sshd presents no certificate and accepts no login.
FROM alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf

# busybox-openrc and crond in the default runlevel, as Alpine's guests have them: the backup jobs run from cron.
# util-linux's mount: the dev stage makes ID-mapped bind mounts, standing in for an unprivileged guest's (DevGuests.ts).
RUN apk add --no-cache openrc tini openssh-server docker busybox-openrc mount \
 && rc-update add sshd default \
 && rc-update add docker default \
 && rc-update add crond default \
 # Tell OpenRC it runs in a container: it skips the services that set up hardware, consoles and mounts.
 && sed -i 's/^#rc_sys=""/rc_sys="docker"/' /etc/rc.conf \
 && grep -qx 'rc_sys="docker"' /etc/rc.conf \
 # Only an ed25519 host key, made at first boot so every guest has its own.
 && echo 'key_types_to_generate="ed25519"' >> /etc/conf.d/sshd \
 # The root account has no password; "*" would keep sshd from logging anyone in as root.
 && sed -i 's/^root:\*:/root::/' /etc/shadow \
 && rm -f /etc/ssh/sshd_config.d/*

# The packages the tests install (test/providers/Host: lighttpd; test/Backups: samba; test/State: postgresql18), kept in apk's cache with the index: the stage network is internal, so apk has no
# mirror to reach and installs from the cache. no-network tells apk so: with an index older than its cache age, it
# would first try to refresh it from every repository and wait out a DNS timeout for each (10 s per install).
RUN mkdir -p /var/cache/apk \
 && ln -s /var/cache/apk /etc/apk/cache \
 && apk update \
 && apk cache download lighttpd lighttpd-openrc samba samba-server-openrc \
    postgresql18 postgresql18-openrc postgresql-common-openrc \
 && echo no-network >> /etc/apk/config

COPY sshd_config /etc/ssh/sshd_config
COPY --chmod=755 dev-guest-init /usr/local/sbin/dev-guest-init

# tini reaps children as PID 1 and forwards SIGTERM (docker stop) to dev-guest-init, which runs `openrc shutdown`.
ENTRYPOINT ["/sbin/tini", "--", "/usr/local/sbin/dev-guest-init"]
