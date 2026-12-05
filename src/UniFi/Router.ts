// The calls the UniFi resources make, on one interface with two implementations: the router's APIs (Live.ts) and an
// in-memory router (Local.ts, over Fake.ts). The resources' code is the same in both modes. Objects here carry the
// router's ids; the resources name each other by name and look the ids up.
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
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
  }
>()("infra-as-effect/UniFi/Router") {}

/** Where the live router is and how to log in to it. */
export class RouterConnection extends Context.Service<
  RouterConnection,
  {
    /** The router's address, `https://<address>`: no proxy, no name another server could answer for. */
    readonly url: string;
    /**
     * The certificate the router presents (PEM): the only one trusted, and its public key the only one accepted.
     * A router that makes a new one (a reset) needs this updated first.
     */
    readonly certificate: string;
    /** The site's internal name, as the classic API knows it. @default "default" */
    readonly site?: string;
    /** A key of the Integration API (Settings → Control Plane → Integrations): networks, zones, policies. */
    readonly apiKey: Redacted.Redacted;
    /**
     * A local account of the router: the classic API, the only one that sets clients' fixed addresses (the
     * Integration API has no call for them).
     */
    readonly login: { readonly username: string; readonly password: Redacted.Redacted };
  }
>()("infra-as-effect/UniFi/Router/RouterConnection") {}
