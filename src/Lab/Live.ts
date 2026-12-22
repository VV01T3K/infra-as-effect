// The live lab's machines and guests, from infra-as-script's `inventory/hosts.yml`, in the target architecture
// (docs/plan.md): every guest an LXC, ci and deploy too, and RustFS's share gone from nas. Each machine is its own
// Proxmox VE, with its own API: its guests are a stack of their own.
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
