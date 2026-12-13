#!/bin/sh
set -eu
chown -R squid:squid /var/spool/squid
if [ ! -d /var/spool/squid/00 ]; then
  squid -N -z -f /etc/squid/squid.conf
fi
rm -f /run/squid.pid
exec squid -N -f /etc/squid/squid.conf
