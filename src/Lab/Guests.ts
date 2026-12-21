import * as Namespace from "alchemy/Namespace";
import type * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as Guests from "../Guests/index.ts";
import type * as Proxmox from "../providers/Proxmox/index.ts";

/** One guest of the lab: what differs between it and the others, and between stages (memory, addresses). */
export interface LabGuest {
  readonly vmid: number;
  /** Its address on the bridge, without the prefix length. */
  readonly address: string;
  /**
   * Its MAC address, in upper case: the same for every guest made with this spec, as the router's DHCP reservations
   * and the neighbours' ARP caches expect. Without one, a guest made again answers its address from a new MAC.
   */
  readonly mac: string;
  readonly os: "alpine" | "debian";
  /** MiB. */
  readonly memory: number;
  /** GiB. */
  readonly disk: number;
  /** @default 1 */
  readonly cores?: number;
  /** Runs Docker: an Alpine guest with nesting and the cgroup delegation (`Guests.dockerHost`). */
  readonly docker?: boolean;
  /** MiB of swap; none: Proxmox VE's default. */
  readonly swap?: number;
  /** Its network, when not the lab's (`LabGuestsProps.network`): another VLAN, say. */
  readonly network?: LabNetwork;
  readonly bindMounts?: ReadonlyArray<Proxmox.BindMount>;
  readonly devices?: ReadonlyArray<Proxmox.Device>;
}

/** A network guests sit on: a bridge of their machine, maybe tagged with a VLAN. */
export interface LabNetwork {
  readonly bridge: string;
  /** VLAN tag on the bridge; none: untagged. */
  readonly vlan?: number;
  /** Prefix length of the network, e.g. 24. */
  readonly prefix: number;
  readonly gateway: string;
}

export interface LabGuestsProps<Name extends string> {
  /** The Proxmox node, as its API names it, and as SSH names the machine. */
  readonly node: string;
  readonly templates: { readonly alpine: string; readonly debian: string };
  /** The guests' network, unless one names its own, and the DNS servers every guest asks. */
  readonly network: LabNetwork & { readonly nameservers: ReadonlyArray<string> };
  readonly guests: { readonly [N in Name]: LabGuest };
}

/** A lab guest once it takes the CA's certificates over SSH: where components deploy. */
export interface LabHost {
  readonly address: string;
  /** SSH destination; settles once its SSH server (and, for a Docker guest, its engine) is set up. */
  readonly host: Output.Output<string>;
}

/**
 * Every guest of the lab, each reachable over SSH with the CA's certificates, Docker guests with their engine set
 * up. Components deploy onto them from a later stack: a target names its engine by address, which no resource here
 * can wait for (docs/decisions.md).
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const LabGuests = <const Name extends string>(id: string, props: LabGuestsProps<Name>) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const made = yield* Effect.forEach(
        Record.toEntries(props.guests),
        ([name, spec]) =>
          Effect.gen(function* () {
            const network = spec.network ?? props.network;
            const guest = yield* Guests.lxc(name, {
              machine: props.node,
              names: [spec.address, name],
              node: props.node,
              vmid: spec.vmid,
              hostname: name,
              template: props.templates[spec.os],
              cores: spec.cores ?? 1,
              memory: spec.memory,
              disk: spec.disk,
              network: {
                bridge: network.bridge,
                address: `${spec.address}/${network.prefix}`,
                gateway: network.gateway,
                mac: spec.mac,
                ...(network.vlan === undefined ? {} : { vlan: network.vlan }),
              },
              nameservers: props.network.nameservers,
              ...(spec.swap === undefined ? {} : { swap: spec.swap }),
              ...(spec.docker === true ? { features: { nesting: true } } : {}),
              ...(spec.bindMounts === undefined ? {} : { bindMounts: spec.bindMounts }),
              ...(spec.devices === undefined ? {} : { devices: spec.devices }),
            });
            if (spec.docker !== true) {
              return [name, { address: spec.address, host: guest.host } satisfies LabHost] as const;
            }
            const engine = yield* Guests.dockerHost(`${name}-docker`, { host: guest.host });
            return [name, { address: spec.address, host: engine.host } satisfies LabHost] as const;
          }),
        { concurrency: "unbounded" },
      );
      return Record.fromEntries(made);
    }),
  );
