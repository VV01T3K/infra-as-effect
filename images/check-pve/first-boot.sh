#!/bin/bash
# Runs once, on the installed system's first boot (proxmox-first-boot). Everything it reports goes to the serial
# console, which `check-pve build` reads: the lines it waits for start with CHECK-PVE.
exec >/dev/ttyS0 2>&1
set -euxo pipefail
trap 'echo "CHECK-PVE-FAILED line $LINENO"' ERR

# Resuming the memory snapshot leaves the clock where the snapshot stopped it. ptp_kvm reads the host's clock, and
# chrony steps to it at any offset, so the clock is right within half a minute of every resume, without the internet.
echo ptp_kvm >/etc/modules-load.d/ptp_kvm.conf
modprobe ptp_kvm
echo "refclock PHC /dev/ptp0 poll 2" >/etc/chrony/conf.d/ptp-kvm.conf
sed -i 's/^makestep .*/makestep 1 -1/' /etc/chrony/chrony.conf
systemctl restart chrony

# The templates in local storage, from the disc `check-pve build` attached: the VM has no way out.
mkdir -p /mnt/template
mount -o ro /dev/disk/by-label/CHECK-PVE-TEMPLATE /mnt/template
template=$(basename /mnt/template/alpine-*.tar.xz)
debian=$(basename /mnt/template/debian-*.tar.zst)
cp "/mnt/template/$template" "/mnt/template/$debian" /var/lib/vz/template/cache/
umount /mnt/template
# Flush disk writes and drop the template-copy page cache so dead buffers aren't frozen into /cache/ram.
sync
echo 3 >/proc/sys/vm/drop_caches

# The stage's way in for root: `check-pve build` made the key and keeps it in its cache. Each run brings its own SSH CA
# in with it (test/fixtures/ProxmoxVe.ts).
install -d -m 0700 /root/.ssh
echo "@NODE_KEY@" >>/root/.ssh/authorized_keys

fingerprint=$(openssl x509 -in /etc/pve/local/pve-ssl.pem -noout -fingerprint -sha256 | cut -d= -f2)

echo "CHECK-PVE-NODE $(hostname)"
echo "CHECK-PVE-FINGERPRINT $fingerprint"
echo "CHECK-PVE-TEMPLATE local:vztmpl/$template"
echo "CHECK-PVE-DEBIAN-TEMPLATE local:vztmpl/$debian"
echo "CHECK-PVE-HOST-KEY $(cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub)"
echo "CHECK-PVE-CA $(base64 -w 0 /etc/pve/pve-root-ca.pem)"
echo CHECK-PVE-DONE
