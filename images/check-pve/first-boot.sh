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

# The thin pool's tpool device, made now so the memory snapshot has it. LVM makes it with the pool's first thin volume
# and checks the pool twice for that (thin_check, about a second in all, several under load), which every stage's
# first guest create paid inside Proxmox VE's storage lock: the other creates waiting on that lock give up after 10 s.
lvcreate -qq -V 4M --name check-pve-warm --thinpool pve/data
lvremove -qq -y pve/check-pve-warm

# Route the node's apt through the check-stage caching package mirror (QEMU guestfwd at 10.0.2.250:3128), turn off the
# subscription-only enterprise sources (which answer 401 without a subscription), and add pve-no-subscription.
for paid in /etc/apt/sources.list.d/pve-enterprise.sources /etc/apt/sources.list.d/ceph.sources; do
  [[ -f $paid ]] && printf 'Enabled: no\n' >>"$paid"
done
cat >/etc/apt/sources.list.d/pve-no-subscription.sources <<'EOF'
Types: deb
URIs: http://download.proxmox.com/debian/pve
Suites: trixie
Components: pve-no-subscription
Signed-By: /usr/share/keyrings/proxmox-archive-keyring.gpg
EOF
cat >/etc/apt/apt.conf.d/99-check-proxy <<'EOF'
Acquire::http::Proxy "http://10.0.2.250:3128";
Acquire::https::Proxy "http://10.0.2.250:3128";
EOF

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
