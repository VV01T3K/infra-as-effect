import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { RouterError } from "./Errors.ts";

/** A network the router is the gateway of: its VLAN, address and DHCP server. */
export interface NetworkSpec {
  readonly name: string;
  /** 1 for the default network, 2 and up for the others. */
  readonly vlan: number;
  /** The router's own address on the network. */
  readonly gateway: string;
  readonly prefixLength: number;
  /** The DHCP server; `undefined`: none (hosts set their address themselves). */
  readonly dhcp: DhcpSpec | undefined;
  /** Forward mDNS between this network and the others (printers, casting). */
  readonly mdns: boolean;
}

export interface DhcpSpec {
  readonly start: string;
  readonly stop: string;
  readonly leaseSeconds: number;
  /** The DNS servers handed out; empty: the router itself. */
  readonly dnsServers: ReadonlyArray<string>;
  /** The search domain handed out; `undefined`: none. */
  readonly domain: string | undefined;
}

export interface ZoneSpec {
  readonly name: string;
  /** The networks in the zone, by id. A network is in one zone only: adding it here takes it out of its last one. */
  readonly networkIds: ReadonlyArray<string>;
}

/** Where a policy's traffic comes from or goes to. */
export interface EndpointSpec {
  readonly zoneId: string;
  /** IPv4 addresses; empty: any address in the zone. */
  readonly addresses: ReadonlyArray<string>;
}

export interface PolicySpec {
  readonly name: string;
  /**
   * What the router's policy has that a spec can't say: `disabled`, a negated or another kind of filter. A spec
   * never has any, so such a policy is never the spec's; an update writes the spec over it.
   */
  readonly unmodelled?: ReadonlyArray<string>;
  readonly action: "allow" | "block";
  /** For `allow`: also let the answers back (the router adds a derived policy for them). */
  readonly allowReturnTraffic: boolean;
  readonly protocol: "all" | "tcp" | "udp";
  readonly source: EndpointSpec;
  readonly destination: EndpointSpec & {
    /** Destination ports; empty: any port. */
    readonly ports: ReadonlyArray<number>;
  };
}

/** A client the router knows by its MAC address, with the name and the fixed address it gives it. */
export interface ClientSpec {
  /** Lowercase, colon-separated. */
  readonly mac: string;
  /** Empty: no name. */
  readonly name: string;
  /** `undefined`: no fixed address (DHCP hands out any). */
  readonly fixedIp: string | undefined;
  /** The network of the fixed address, by id; `undefined` without one. */
  readonly networkId: string | undefined;
}

/** A switch port's settings: what the device's override for the port says. */
export interface PortSpec {
  /** Empty: no name. */
  readonly name: string;
  /** The untagged network, by id. */
  readonly nativeNetworkId: string;
  /** The networks it also carries, tagged: every one, none, a chosen few (`customize`), or the port is off. */
  readonly forward: "all" | "native" | "customize" | "disabled";
  /** Whether tagged traffic of networks made later is let through (`auto`) or not (`block_all`). */
  readonly taggedVlanMgmt: "auto" | "block_all";
  /** The router's `setting_preference`: its own choice of the port's link settings, or the ones set by hand. */
  readonly settingPreference: "auto" | "manual";
}

/**
 * A port's settings as the router has them: each `undefined` when the override doesn't say it (the router's default
 * then), and as a string, since a router may hold a value no spec has.
 */
export type PortSettings = { readonly [K in keyof PortSpec]?: string | undefined };

/** Whether a port's settings are what `spec` says. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- a plain predicate of two values, no data-first form.
export const isPort = (settings: PortSettings | undefined, spec: PortSpec) =>
  settings !== undefined &&
  settings.name === spec.name &&
  settings.nativeNetworkId === spec.nativeNetworkId &&
  settings.forward === spec.forward &&
  settings.taggedVlanMgmt === spec.taggedVlanMgmt &&
  settings.settingPreference === spec.settingPreference;

/** One port of a device the router manages (a switch, or the gateway's own ports). */
export interface StoredPort {
  /** The device's MAC address, lowercase. */
  readonly device: string;
  /** From 1, as the device's port table numbers its ports. */
  readonly index: number;
  /** `undefined`: the router has no override for the port, so it has every default. */
  readonly settings: PortSettings | undefined;
}

/**
 * The ports of the devices the router manages. A port is never made or deleted: it is there while its device is.
 * There is no call per port: a write reads the device and writes its whole list of overrides back.
 */
export interface Ports {
  /** The port; `undefined`: the router manages no such device, or it has no such port. */
  readonly read: (
    device: string,
    index: number,
  ) => Effect.Effect<StoredPort | undefined, RouterError>;
  /**
   * Writes the fields of `spec` into the port's override; the device's other ports, and the port's settings the spec
   * has no field for, stay as the router has them. Returns once the device has taken the change.
   */
  readonly write: (
    device: string,
    index: number,
    spec: PortSpec,
  ) => Effect.Effect<StoredPort, RouterError>;
}

/** An object as the router has it. */
export type Stored<Spec> = Spec & {
  readonly id: string;
  /** Made by the router itself (the built-in zones, the default network): never created or deleted here. */
  readonly system: boolean;
};

/** One kind of object on the router. Lists are short on a home router: every lookup lists. */
export interface Collection<Spec> {
  readonly list: Effect.Effect<ReadonlyArray<Stored<Spec>>, RouterError>;
  readonly create: (spec: Spec) => Effect.Effect<Stored<Spec>, RouterError>;
  /** Writes every field of `spec`; settings the spec has no field for stay as the router has them. */
  readonly update: (id: string, spec: Spec) => Effect.Effect<Stored<Spec>, RouterError>;
  readonly remove: (id: string) => Effect.Effect<void, RouterError>;
}

/** The calls the UniFi resources make: the router's APIs (Live.ts) or an in-memory router (Local.ts). */
export class Router extends Context.Service<
  Router,
  {
    readonly networks: Collection<NetworkSpec>;
    readonly zones: Collection<ZoneSpec>;
    readonly policies: Collection<PolicySpec>;
    /**
     * Clients are never deleted: the router makes one for every device it sees. Removing a client's name and
     * fixed address is an update.
     */
    readonly clients: Omit<Collection<ClientSpec>, "remove">;
    readonly ports: Ports;
  }
>()("infra-as-effect/providers/UniFi/Router") {}
