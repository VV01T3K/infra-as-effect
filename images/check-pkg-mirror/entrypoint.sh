#!/bin/sh
set -eu
# Docker's standard output and error are pipes only root may open, and Squid opens its logs anew after it becomes
# the squid user: hand them to that user, or Squid can't open its logs.
chown squid:squid /proc/self/fd/1 /proc/self/fd/2
chown -R squid:squid /var/spool/squid
if [ ! -d /var/spool/squid/00 ]; then
  squid -N -z -f /etc/squid/squid.conf
fi
rm -f /run/squid.pid
exec squid -N -f /etc/squid/squid.conf
