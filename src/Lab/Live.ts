// The live lab's machines and guests, from infra-as-script's `inventory/hosts.yml`, in the target architecture
// (docs/plan.md): every guest an LXC, ci and deploy too, and RustFS's share gone from nas. Each machine is its own
// Proxmox VE, with its own API: its guests are a stack of their own.
import * as Inventory from "../Inventory.ts";
import type { RouterProps } from "../Router/index.ts";
import type { PinnedImage } from "../Target.ts";
import type { LabGuest, LabNetwork } from "./Guests.ts";

/**
 * The Proxmox machines, by the name their API and SSH know them by: each one's SSH host key, and the CA its API's
 * certificate comes from (Proxmox VE's own, per machine), as infra-as-script's `inventory/known_hosts` and
 * `inventory/proxmox-ca/` have them.
 */
export const machines = {
  torus: {
    address: "10.1.0.30",
    hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPYK8vKLSIFwjHEbcXztjTRC1CZUqxspfK1ruO/Dv+5S",
    apiCa: `-----BEGIN CERTIFICATE-----
MIIF3TCCA8WgAwIBAgIUDQv2seeJdwjYYoN3ppWS9fm+7IIwDQYJKoZIhvcNAQEL
BQAwdjEkMCIGA1UEAwwbUHJveG1veCBWaXJ0dWFsIEVudmlyb25tZW50MS0wKwYD
VQQLDCQ1OGI4M2E4My05OGExLTQ0OTgtODExYy02NWUwNmFjZDMzNjYxHzAdBgNV
BAoMFlBWRSBDbHVzdGVyIE1hbmFnZXIgQ0EwHhcNMjYxMDAyMjMxMTM3WhcNMzYw
OTI5MjMxMTM3WjB2MSQwIgYDVQQDDBtQcm94bW94IFZpcnR1YWwgRW52aXJvbm1l
bnQxLTArBgNVBAsMJDU4YjgzYTgzLTk4YTEtNDQ5OC04MTFjLTY1ZTA2YWNkMzM2
NjEfMB0GA1UECgwWUFZFIENsdXN0ZXIgTWFuYWdlciBDQTCCAiIwDQYJKoZIhvcN
AQEBBQADggIPADCCAgoCggIBALu5YS826z/r430LUdcp4wXOQKXG378g04+7stWW
nTofJGXBWj+m76UitKv+aUJZdZFiQT/R/Vtbbmk1HzTbBAyCB2o6/GIlATn3vi6a
t1Fxvkuu0yubX261W7+Bn5ExUJlGw7tsEkoMhVhKkYt0PkFYAk064vKqY4icXLIW
UjSP6z7dOaE+KyRbDtfctbyufV1CM1LSi5wSCfMS8AMcfhlnxtW4JtBoXcgq38QY
LjqWJ5FuJgCTyfESsc0vXNnLjD2kDO6FqBjbqgXKJ1lA/C2cNdzdbhi69zzEs5Xi
NLTktetZt1DPoh/FruZEOpEbc6hhdy3+OaQVbwv/HcaCVGB6NZrWENvkIqb+Ddbf
aXERaNdKIF/aaB+cD8SYEzWmJYThpvkfdUUgRWflcSRaJQP76/ZAqZ92CLpzIqVy
AGC4oUAuueOY8mIyc3PRDwERwNm98zJ4fAJOyNDdlreIUSOoZ1GS8uHY0MDro5lL
B0A/PEaDPo2pfKsdqP9AVpXIVyzd5Bm8mD6u9KGSaCqFC88cSY30zHMX695CReWU
h44xNF5Hps8XXmBgBHNlT8Cbf+zyaOysUOPHVa3TNU5Od5QzjsHVSyd//XsfcXRo
hxSSFo6SXL2bh38XxEi1yATU1W4l+JNqrxFI3lBrSR8TLelRSxZdhs4gY/bqG8I2
9681AgMBAAGjYzBhMB0GA1UdDgQWBBSKFmHxSz/IYHT4naj2hXEFKUuWhTAfBgNV
HSMEGDAWgBSKFmHxSz/IYHT4naj2hXEFKUuWhTAPBgNVHRMBAf8EBTADAQH/MA4G
A1UdDwEB/wQEAwIBBjANBgkqhkiG9w0BAQsFAAOCAgEAI9ITBHQtf4sghpsV/iZF
IBgSrgtlpevC/HNLqABpUXfoYPZL6ZpFHi/tU26qZEFlTHZWU5vcZ1ldJi4AJF4U
p0u+0azOPGpVCF8wXBl0zoIer0Jfx1cdD3NnmloYTKpEoSehGMkDn4KhfoK3eYA6
weJiHRSZk4LZSPxWFYuwgpoOnflpvTMSamYKgJlqFaAUmoczB9/fWWVTp7z8cvzp
DO5/Nw2iwqbCkEcVYZn39rLjcxpNeF6BIohg+uuvKv8YoRTJPh5Zwmp91Wsh+KWg
q/FiDaTjgXim5FDVaF16/8VnDtp3l7uJ1kKusXAN0DgbIWf5mp+I5k5Wy1sO7vbw
Nsrb2xewgTVyw6ZFdN0lQfAIUlPXsEmTX9NHlaIuRM/NrnwXRlEoPDXZC0tXb3Ld
GAJWCAOTU96+kTyUL4xXoNVLrjA4C7qSbQosBq2wyPjn1UAaGvI6liVWUaG0VOk9
yvXQ+KmNVw0WsDgBgMR+5aX1DCfsTlX55wc0VwzoGxOv7uYK4e49JWJ+6ttREeqL
fyD6j/dvqSsdwEl4PV5hkS03X88WPoToZdLZ2oFN89L+l4/MAUJURTCQZh9GHw75
XKkdM4S/1ZBkk7szd69dvmymCLXSPOSN1hciz1kHJwLsmaMidb1PyJrGy2TMzX7B
kr6vOHFwT9tXSWfXrzyojww=
-----END CERTIFICATE-----`,
  },
  kestrel: {
    address: "10.1.0.2",
    hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAOpi+voCq7BMFPajDPZV+T85JOzK7Kf9NimCXpXQQyN",
    apiCa: `-----BEGIN CERTIFICATE-----
MIIF3TCCA8WgAwIBAgIUBFrsKOPZmIVEXZ0RNGkZU7p18eowDQYJKoZIhvcNAQEL
BQAwdjEkMCIGA1UEAwwbUHJveG1veCBWaXJ0dWFsIEVudmlyb25tZW50MS0wKwYD
VQQLDCQxMzZlZmE3My1lZGFlLTQ2ZDEtYTNiMS04NjNjYWRlNTQ4NmMxHzAdBgNV
BAoMFlBWRSBDbHVzdGVyIE1hbmFnZXIgQ0EwHhcNMjYxMDAzMTQxNjE1WhcNMzYw
OTMwMTQxNjE1WjB2MSQwIgYDVQQDDBtQcm94bW94IFZpcnR1YWwgRW52aXJvbm1l
bnQxLTArBgNVBAsMJDEzNmVmYTczLWVkYWUtNDZkMS1hM2IxLTg2M2NhZGU1NDg2
YzEfMB0GA1UECgwWUFZFIENsdXN0ZXIgTWFuYWdlciBDQTCCAiIwDQYJKoZIhvcN
AQEBBQADggIPADCCAgoCggIBAMTGKnJENSIH1xfXRAw7aV4tfu/hMFZvAI1y+9r6
36lV1BEXZD5c//K58Omo5lDlJE6uVVcDJAfkts4aUTMnvZOeVrvRUFBIbsuDQVkR
PeKC9V4q2f/SkrQ6BxGaqkQjYacwIjdoMMrYl3HLaa0N2jVnD8AzbYThyM13xLGM
1PbGZ3iJ/g77M1AX774QLdrtgJhdZEhhjocwGmEMxibeQulCDkt+7EHGEwgLSCnb
JJ6CJT7ijCgIctzhzsT45Hvfv+dUbORNsTkP4bmp0xnd/fE1OzWDLGjvpYTHarLo
iBd/cq+A5tp11ksq/WEIoxbeP7J9IIgiECXXnrnEsyeLLhXaRfB0jQQY0QhskncK
s6ksphO0RRUyUatgL0c4pKDRs/KQg/huWU4hLetRsQtDYazhf7Zn7d/iQvfUc/Pm
/Yv2s8Nk1p279vhchBSpoLUxS2vpe0nJ/2G9S2Yp1T+wyZ62twVT8M0zZotZIwTT
oS9gRHekE8mAxhPCkM8loSaYuSux7GT7NKXCukWvRgprHb8YToTyni6+8DYncUkf
W7IoeRkAw0HdTfIGsV9NihuvXkQ0ov02dJf7ITgbQDiEfWp8nHudzT9aAybtKB58
LoY15ZhKVuc/XA++ioJFDWNMqSDfMHlvIzpWXgvXX6n6Yy5aNEx4PBb6oKo9klOQ
EGW3AgMBAAGjYzBhMB0GA1UdDgQWBBRpyK7vl+MGNXobLORsmKJhoZK4MTAfBgNV
HSMEGDAWgBRpyK7vl+MGNXobLORsmKJhoZK4MTAPBgNVHRMBAf8EBTADAQH/MA4G
A1UdDwEB/wQEAwIBBjANBgkqhkiG9w0BAQsFAAOCAgEAWqMYZHSz7pvdIyEsbBw5
9ETDiUw2zz6IFzgfvHvvbkyza4CaZKBzIF+gYKrlmNYrESQDyYHyJvhT4JHpb52k
kfyQm6/L+7NNsgUznhPj55KpjXEzIwMP6Sm/D2hv1B0Xr8u1oqOYl4aG/2e1xtSq
rdWVZYL2pSUKCqftEk1Ch/YXXwr1VX3Sr9G329hRs9etFD//+LQDImWeO5NrzAEH
rYUF7e9/Uj6HAnJ+NbBWn5wdYwjSfwtV1ncrTXaZAm3PT4ZsQZwez2KekGxlOs+b
d7u/ZpLvpjWZcA6bu8lFMahpOtalef1IoIfvZtI/zPrHnAs0R2qUsaa/6O+Bo7/C
0rQliHy6T7dGUyGjRcxpUznTBTSI0KaMPvtFD61Jf6y04HouJ6Oj3cUrQA2vmMCx
uJ6hWLI2Gorh0tFGXsVDG55PGShKGsfzxxmMm8NCa4zHAsMBxxiMSoL7vseC0xNr
bSYaPgBjCK9kM3WsSMmpKIQdejDd3WtHp125o3ewf6nped8PSD0VkaPqsS2W6igd
WN8UhKeBk4IWy3wkJVHQhxeZayEahUgVqnT3iZ655MXGDYCBAOe0q35OguhUkj/x
CwcoVD5ILR97Jt0m0nEifzpT8MBLVGm9vLtaXOHFH0X3s+cm8+t/wMOqvX2SwVsz
cHoGTGVDDNFpZgy+S3xX148=
-----END CERTIFICATE-----`,
  },
} as const;

/**
 * The LXC templates OpenTofu downloaded to each machine's `local` storage (infra-as-script's `lxc_templates`): a
 * template only seeds a new guest.
 */
export const templates = {
  alpine: "local:vztmpl/alpine-3.24-default_20261105_amd64.tar.xz",
  debian: "local:vztmpl/debian-13-standard_13.6-1_amd64.tar.zst",
} as const;

export type Machine = keyof typeof machines;

/** OpenBao's address for clients, through zoltan's Traefik. */
export const openBaoAddress = "https://bao.lab.wsiwiec.com";

/** The lab's domains: names for the lab's own networks, and public ones. */
export const domains = { lan: "lab.wsiwiec.com", public: "wsiwiec.com" } as const;

/** The DNS cluster's own domain, below the lab's: it never changes once made. */
export const dnsDomain = `dns.${domains.lan}`;

/** The name each service with a certificate of the lab's CA is asked for (`Access`). */
export const serviceNames = {
  dnsZoltan: `zoltan.${dnsDomain}`,
  dnsEngi: `engi.${dnsDomain}`,
  forgejo: `git.${domains.lan}`,
  appsProxy: `mantis.${domains.lan}`,
  pdm: `pdm.${domains.lan}`,
} as const;

/** The router's networks guests sit on, on each machine's `vmbr0`. VLAN 1 is the bridge's untagged one. */
export const networks = {
  management: { bridge: "vmbr0", prefix: 24, gateway: "10.1.0.1" },
  infra: { bridge: "vmbr0", vlan: 20, prefix: 24, gateway: "10.20.0.1" },
} as const satisfies Readonly<Record<string, LabNetwork>>;

/**
 * The DNS servers guests ask (docs/decisions.md, "Access and secrets"): a public one while the lab's own DNS isn't
 * up, then the lab's, Technitium on zoltan and engi. Never both: Alpine asks every server at once.
 */
export const nameservers = {
  bootstrap: ["1.1.1.1"],
  lab: ["10.20.0.10", "10.20.0.20"],
} as const;

/**
 * The guests on each machine, at the old guests' addresses and sizes. The switch-over rebuilds side by side
 * (docs/plan.md): each new guest has the old one's vmid + 1000 and a MAC of its own, Proxmox VE's prefix and the
 * vmid, so stopping it and starting the old one rolls back.
 */
export const guests = {
  torus: {
    engi: {
      vmid: 3020,
      address: "10.20.0.20",
      mac: "BC:24:11:00:30:20",
      os: "alpine",
      memory: 2048,
      disk: 16,
      cores: 2,
      docker: true,
    },
    ci: {
      vmid: 3030,
      address: "10.20.0.30",
      mac: "BC:24:11:00:30:30",
      os: "alpine",
      memory: 4096,
      disk: 32,
      cores: 4,
      docker: true,
    },
    deploy: {
      vmid: 3031,
      address: "10.20.0.31",
      mac: "BC:24:11:00:30:31",
      os: "alpine",
      memory: 2048,
      disk: 16,
      docker: true,
    },
    nas: {
      vmid: 3040,
      address: "10.20.0.40",
      mac: "BC:24:11:00:30:40",
      os: "alpine",
      memory: 1024,
      disk: 8,
      // `tank`'s files dataset.
      bindMounts: [{ source: "/tank/files", path: "/srv/files" }],
    },
    interloper: {
      vmid: 1105,
      address: "10.1.0.105",
      mac: "BC:24:11:00:11:05",
      os: "debian",
      memory: 512,
      swap: 512,
      disk: 2,
      network: networks.management,
      devices: [{ path: "/dev/net/tun" }],
    },
  },
  kestrel: {
    zoltan: {
      vmid: 3010,
      address: "10.20.0.10",
      mac: "BC:24:11:00:30:10",
      os: "alpine",
      memory: 8192,
      disk: 100,
      cores: 4,
      docker: true,
    },
    pdm: {
      vmid: 3011,
      address: "10.20.0.11",
      mac: "BC:24:11:00:30:11",
      os: "debian",
      memory: 2048,
      disk: 10,
      cores: 2,
    },
    mantis: {
      vmid: 3050,
      address: "10.20.0.50",
      mac: "BC:24:11:00:30:50",
      os: "alpine",
      memory: 6144,
      disk: 40,
      cores: 2,
      docker: true,
    },
  },
} as const satisfies { readonly [M in Machine]: Readonly<Record<string, LabGuest>> };

/** The guests with data, by their address: each backs up to torus itself. */
export const backupWriters = {
  zoltan: guests.kestrel.zoltan.address,
  engi: guests.torus.engi.address,
  mantis: guests.kestrel.mantis.address,
} as const;

/**
 * The router: its address, and its own certificate, self-signed for `unifi.local` until 2028-12-29. A reset router
 * makes another one.
 */
export const router = {
  address: "10.0.0.1",
  serverName: "unifi.local",
  ca: `-----BEGIN CERTIFICATE-----
MIIDNTCCAh2gAwIBAgIJQ3bfqb6BzbJeMA0GCSqGSIb3DQEBCwUAMBYxFDASBgNV
BAMTC3VuaWZpLmxvY2FsMB4XDTI2MDkyNjE2MjUwNloXDTI4MTIyOTE2MjUwNlow
FjEUMBIGA1UEAxMLdW5pZmkubG9jYWwwggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAw
ggEKAoIBAQCY55EfxKrg2DX3zoteWECd6wp2eb+Llb4bNMuJsFxQcSbjcGpzznwB
DTdxbYeVEFm0+jE1elUBdWR96iC1JNL0rTvzM1JncPpxRW/2g1WWzSscrtR23/Q4
6eUuXbdn9uNBYSW3anCYYMYS7141Ezf7TEgAu2HCfFc4WSYteeOdOudjpmlgL8Xh
9/QA1t+tWEElGLdhMXPtr2++ZfGPH5xbYuEx6Mxwp+aYP9JVeRagnDD+mS23TZKf
DLu2tKbrENxOc5MegPRdLTMx6qsUr40VZoloZw1Mj+cjTURgaSuDYCfOil4s0pFU
vWIhH3pWH4WZUqsrOpiCLWN/09ayi9X3AgMBAAGjgYUwgYIwCwYDVR0PBAQDAgL0
MDEGA1UdJQQqMCgGCCsGAQUFBwMBBggrBgEFBQcDAgYIKwYBBQUHAwMGCCsGAQUF
BwMIMEAGA1UdEQQ5MDeCC3VuaWZpLmxvY2Fsgglsb2NhbGhvc3SCBVs6OjFdhwR/
AAABhxD+gAAAAAAAAAAAAAAAAAABMA0GCSqGSIb3DQEBCwUAA4IBAQCS1IMApnWM
hILZRomFKwvNWRZJARCKBhNA90bTo+mLEnaEZKwmwwPC68BDEYh5hML9kJmB6lH4
Yz+5nRpkw34p7zGR/JMn/E4iHxbcpY9SFTie/UxizuVpLFGG0ejZPYGCGp64/UOk
p0m4SKUOjqvMgueVd+S2Yioar37Ea2QXM6YWDGJPZcT3HWjY/+ThyndoUOkTQnIM
4jxXIwA7anMw5MvF+CSi2AlJxAPhgdv++JlJn/BazA94z0DKeEtGR+4BRrmsPJZ5
VTx9MlkgC4Rgs/LLdhR25CYOGqDsSafwkDZJuYJ5+MocStqb8aBnyAnonHb3gwMN
mHwM3xbAr3il
-----END CERTIFICATE-----`,
} as const;

/** What every DHCP server hands out but the default network's: the lab's DNS, and names below its domain. */
const labDhcp = { dnsServers: nameservers.lab, domain: domains.lan } as const;

/** A trunk: the machines' network untagged, every other tagged. */
const trunk = { network: "management", forward: "all" } as const;
/** The personal network alone. */
const personalOnly = {
  network: "personal",
  forward: "native",
  taggedVlanMgmt: "block_all",
} as const;

const machineAddresses = [machines.torus.address, machines.kestrel.address] as const;

/**
 * What the router is set to (`stacks/router.ts`). The guests' zone may start no connection into `Internal`, where the
 * machines are, but the ones named here. Each machine's own firewall lets in on its own terms.
 *
 * Set by hand on the router, and left as it is: UniFi OS, the WAN, the VPN tunnel, the devices' adoption and names, the
 * built-in zones and policies, and the Wi-Fi access point's fixed address (10.0.0.2). Not here because this repo is
 * public: a Wi-Fi MAC address can be looked up to where it is.
 */
export const routerSettings = {
  networks: {
    // The router's own network: the machines' and interloper's.
    management: {
      name: "Default",
      vlan: 1,
      address: "10.1.0.1/24",
      // Its hosts ask the router, so they resolve names while the lab's DNS is down.
      dhcp: { start: "10.1.0.200", stop: "10.1.0.254", domain: "localdomain" },
      mdns: true,
    },
    personal: {
      name: "Personal",
      vlan: 10,
      address: `${router.address}/24`,
      dhcp: { start: "10.0.0.6", stop: "10.0.0.254", ...labDhcp },
      mdns: true,
    },
    infra: {
      name: "Infra",
      vlan: networks.infra.vlan,
      address: `${networks.infra.gateway}/24`,
      dhcp: { start: "10.20.0.200", stop: "10.20.0.250", ...labDhcp },
      mdns: true,
    },
  },
  zones: { infra: { name: "Infra", networks: ["infra"] } },
  // Named as infra-as-script named them: that is how the router's own are found.
  policies: {
    "internal-to-infra": {
      name: "Allow Internal to Infra",
      action: "allow",
      source: { zone: "Internal" },
      destination: { zone: "infra" },
    },
    // PDM; CI's plans and deploys.
    "proxmox-api": {
      name: "Allow api_from to Proxmox API",
      action: "allow",
      protocol: "tcp",
      source: {
        zone: "infra",
        addresses: [
          guests.kestrel.pdm.address,
          guests.torus.ci.address,
          guests.torus.deploy.address,
        ],
      },
      destination: { zone: "Internal", addresses: machineAddresses, ports: [8006] },
    },
    // CI's deploys: the machines, and the one guest that is not in the guests' network.
    "deploy-ssh": {
      name: "Allow ci_ssh_from to Proxmox SSH",
      action: "allow",
      protocol: "tcp",
      source: { zone: "infra", addresses: [guests.torus.deploy.address] },
      destination: {
        zone: "Internal",
        addresses: [...machineAddresses, guests.torus.interloper.address],
        ports: [22],
      },
    },
    // restic, over SFTP.
    backups: {
      name: "Allow backups to torus",
      action: "allow",
      protocol: "tcp",
      source: {
        zone: "infra",
        addresses: [backupWriters.zoltan, backupWriters.engi, backupWriters.mantis],
      },
      destination: { zone: "Internal", addresses: [machines.torus.address], ports: [22] },
    },
  },
  devices: {
    // USW Flex Mini
    "flex-mini": {
      mac: "58:d6:1f:5a:44:69",
      ports: {
        1: { name: "uplink (UCG port 1)", ...trunk },
        3: { name: "torus", ...trunk },
        4: { name: "Port 4", ...personalOnly },
        5: { name: "kestrel", ...trunk },
      },
    },
    // UCG Ultra, the router itself
    gateway: {
      mac: "74:fa:29:55:44:53",
      ports: {
        1: { name: "Flex Mini", ...trunk },
        2: { name: "Port 2 (Archer AP)", ...personalOnly, settingPreference: "manual" },
        4: { name: "desk", network: "personal", forward: "customize" },
      },
    },
  },
  clients: {
    torus: {
      mac: "c4:65:16:af:f3:ea",
      address: machines.torus.address,
      network: "management",
    },
    kestrel: {
      mac: "e0:51:d8:1a:12:db",
      address: machines.kestrel.address,
      network: "management",
    },
  },
} as const satisfies RouterProps<"management" | "personal" | "infra", "infra">;

/**
 * Every name the lab's DNS and its proxy (Traefik on zoltan) serve. `ca`: of the certificates the services show the
 * proxy (`Access`).
 */
export const inventory = (ca: string) =>
  Inventory.make({
    domains,
    hosts: {
      torus: { address: machines.torus.address },
      kestrel: { address: machines.kestrel.address },
      zoltan: { address: guests.kestrel.zoltan.address },
      // Not `pdm` and `unifi`: those names are routes, through the proxy.
      "pdm-guest": { address: guests.kestrel.pdm.address },
      router: { address: router.address },
      mantis: { address: guests.kestrel.mantis.address },
      engi: { address: guests.torus.engi.address },
      ci: { address: guests.torus.ci.address },
      deploy: { address: guests.torus.deploy.address },
      nas: { address: guests.torus.nas.address },
      interloper: { address: guests.torus.interloper.address },
    },
    backends: {
      // Plain HTTP on its Docker network alone: Traefik joins it.
      openbao: { host: "zoltan", container: "openbao", port: 8200 },
      forgejo: { host: "zoltan", port: 3000, tls: { serverName: serviceNames.forgejo, ca } },
      pdm: { host: "pdm-guest", port: 8443, tls: { serverName: serviceNames.pdm, ca } },
      router: {
        host: "router",
        port: 443,
        tls: { serverName: router.serverName, ca: router.ca },
      },
      apps: { host: "mantis", port: 443, tls: { serverName: serviceNames.appsProxy, ca } },
    },
    routes: {
      bao: { backend: "openbao", exposure: "lan" },
      git: { backend: "forgejo", exposure: "lan" },
      pdm: { backend: "pdm", exposure: "lan" },
      unifi: { backend: "router", exposure: "lan" },
      cruise: { backend: "apps", exposure: "public" },
    },
  });

/** What the lab's DNS blocks, downloaded again every 24 hours, and what it answers all the same. */
export const dns = {
  blocklists: [
    // AdGuard DNS filter
    "https://adguardteam.github.io/HostlistsRegistry/assets/filter_1.txt",
    // AdAway Default Blocklist
    "https://adguardteam.github.io/HostlistsRegistry/assets/filter_2.txt",
    // Steven Black's List
    "https://adguardteam.github.io/HostlistsRegistry/assets/filter_33.txt",
    // POL: CERT Polska malicious domains
    "https://adguardteam.github.io/HostlistsRegistry/assets/filter_41.txt",
    // POL: Polish filters for Pi-hole
    "https://adguardteam.github.io/HostlistsRegistry/assets/filter_14.txt",
    // HaGeZi's Pro++
    "https://adguardteam.github.io/HostlistsRegistry/assets/filter_51.txt",
    // HaGeZi's DNS Rebind Protection
    "https://adguardteam.github.io/HostlistsRegistry/assets/filter_71.txt",
    // HaGeZi's DynDNS Blocklist
    "https://adguardteam.github.io/HostlistsRegistry/assets/filter_54.txt",
    // HaGeZi's The World's Most Abused TLDs
    "https://adguardteam.github.io/HostlistsRegistry/assets/filter_56.txt",
    "https://v.firebog.net/hosts/Easyprivacy.txt",
    "https://v.firebog.net/hosts/Prigent-Ads.txt",
    "https://raw.githubusercontent.com/crazy-max/WindowsSpyBlocker/master/data/hosts/spy.txt",
    "https://hostfiles.frogeye.fr/firstparty-trackers-hosts.txt",
    "https://raw.githubusercontent.com/DandelionSprout/adfilt/master/Alternate%20versions%20Anti-Malware%20List/AntiMalwareHosts.txt",
    "https://v.firebog.net/hosts/Prigent-Crypto.txt",
    "https://phishing.army/download/phishing_army_blocklist_extended.txt",
    "https://gitlab.com/quidsup/notrack-blocklists/raw/master/notrack-malware.txt",
    "https://raw.githubusercontent.com/Spam404/lists/master/main-blacklist.txt",
    "https://raw.githubusercontent.com/AssoEchap/stalkerware-indicators/master/generated/hosts",
    "https://urlhaus.abuse.ch/downloads/hostfile/",
    "https://lists.cyberhost.uk/malware.txt",
    "https://v.firebog.net/hosts/static/w3kbl.txt",
    "https://raw.githubusercontent.com/anudeepND/blacklist/master/adservers.txt",
    "https://pgl.yoyo.org/adservers/serverlist.php?hostformat=hosts&showintro=0&mimetype=plaintext",
    "https://raw.githubusercontent.com/bigdargon/hostsVN/master/hosts",
  ],
  allowed: [
    // Research Cruise's error reports: its Sentry organization alone, so other Sentry traffic stays blocked.
    "o4511473684840448.ingest.de.sentry.io",
  ],
} as const;

/** Cloudflare's side of the lab: the zone the public domain is in, and the tunnel to zoltan. */
export const edge = {
  zone: domains.public,
  tunnel: "lab",
  // `lab` gets a record of its own, so the zone's wildcard, another server's, never answers for the names below it.
  records: [{ name: domains.lan, type: "TXT", content: "names for the lab's own networks" }],
} as const;

/** The tunnel's private network on zoltan, clear of Docker's own pools. */
export const ingress = {
  subnet: "172.31.255.0/29",
  connector: "172.31.255.2",
  proxy: "172.31.255.3",
} as const;

const jobImages = {
  /** Node, which most actions need, on Debian without build libraries. */
  checks: {
    name: "docker.io/library/node",
    tag: "24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6",
  },
  /** Bun on Alpine: a deploy job adds the few packages it needs. */
  deploys: {
    name: "docker.io/oven/bun",
    tag: "1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645",
  },
} as const satisfies Record<string, PinnedImage>;

/** Forgejo's administrator for the deploys, the lab's repository, and what CI's jobs run in. */
export const forgejo = {
  admin: { username: "infra", email: `infra@${domains.lan}` },
  repository: { owner: "voitech", name: "infra-as-effect", description: "The lab's code" },
  jobImages,
} as const;

/** interloper on the tailnet: its tag, and the networks it leads to (the personal one, the machines', the guests'). */
export const tailnet = {
  tags: ["tag:interloper"],
  routes: ["10.0.0.0/24", "10.1.0.0/24", "10.20.0.0/24"],
  exitNode: true,
} as const;
