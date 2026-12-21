// The live lab's machines and guests, from infra-as-script's `inventory/hosts.yml`, in the target architecture
// (docs/plan.md): every guest an LXC, ci and deploy too, and RustFS's share gone from nas. Each machine is its own
// Proxmox VE, with its own API: its guests are a stack of their own.
import type { LabGuest, LabNetwork } from "./Guests.ts";

/** The Proxmox machines, by the name their API and SSH know them by. */
export const machines = {
  torus: { address: "10.1.0.30" },
  kestrel: { address: "10.1.0.2" },
} as const;

export type Machine = keyof typeof machines;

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
