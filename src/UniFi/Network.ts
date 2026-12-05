// UniFi.Network: a network (VLAN) the router is the gateway of, with its DHCP server.
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Str from "effect/String";
import { InvalidUniFiProps } from "./Errors.ts";
import {
  isIpv4,
  lifecycle,
  type ObjectAttributes,
  type ObjectKind,
  type ObjectProps,
} from "./Object.ts";
import type { Providers } from "./Providers.ts";
import { type NetworkSpec, Router } from "./Router.ts";

export interface NetworkDhcp {
  /** First address handed out. */
  readonly start: string;
  /** Last address handed out. */
  readonly stop: string;
  /** @default 86400 (a day) */
  readonly leaseSeconds?: number;
  /** DNS servers handed out, in order; none: the router itself. */
  readonly dnsServers?: ReadonlyArray<string>;
  /** Search domain handed out. */
  readonly domain?: string;
}

export interface NetworkProps extends ObjectProps {
  /** Its name on the router, which finds it before the first deploy. Renaming changes it in place. */
  readonly name: string;
  /** 1 for the default network. Changes in place. */
  readonly vlan: number;
  /** The router's address on the network, with the prefix length: `10.20.0.1/24`. */
  readonly address: string;
  /** Its DHCP server; none: the router hands out no addresses (or relays, if set so by hand). */
  readonly dhcp?: NetworkDhcp;
  /**
   * Forward mDNS between this network and the others (printers, casting).
   * @default false
   */
  readonly mdns?: boolean;
}

export interface NetworkAttributes extends ObjectAttributes {
  readonly name: string;
  readonly vlan: number;
}

/**
 * A network the router is the gateway of. A network that exists before the first deploy (found by `name`, or by
 * `id`) is taken over only with `adopt(true)` or `--adopt`. Settings the props have no field for (IPv6, isolation,
 * internet access, ...) stay as the router has them. Removing the resource deletes the network; the default
 * network is built in and kept.
 *
 * @example
 * ```typescript
 * const infra = yield* UniFi.Network("infra", {
 *   name: "Infra",
 *   vlan: 20,
 *   address: "10.20.0.1/24",
 *   dhcp: { start: "10.20.0.200", stop: "10.20.0.250", dnsServers: ["10.20.0.54", "10.20.0.55"] },
 *   mdns: true,
 * });
 * ```
 */
export interface Network extends Resource<
  "UniFi.Network",
  NetworkProps,
  NetworkAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const Network = Resource<Network>("UniFi.Network");

const invalid = (prop: string, reason: string) =>
  InvalidUniFiProps.make({ resourceType: "UniFi.Network", prop, reason });

const validate = Effect.fnUntraced(function* (props: NetworkProps) {
  if (Str.trim(props.name) === "") return yield* invalid("name", "is empty");
  if (!Number.isInteger(props.vlan) || props.vlan < 1 || props.vlan > 4009) {
    return yield* invalid("vlan", `${props.vlan} is not a VLAN (1 to 4009)`);
  }
  const [gateway, prefix = ""] = Str.split("/")(props.address);
  const prefixLength = Number(prefix);
  if (!isIpv4(gateway) || !/^\d+$/.test(prefix) || prefixLength < 8 || prefixLength > 30) {
    return yield* invalid(
      "address",
      `${props.address} is not an address with a prefix length (8 to 30)`,
    );
  }
  if (props.dhcp !== undefined) {
    const { dhcp } = props;
    for (const [prop, value] of [
      ["dhcp.start", dhcp.start],
      ["dhcp.stop", dhcp.stop],
      ...Arr.map(
        dhcp.dnsServers ?? [],
        (server, index) => [`dhcp.dnsServers[${index}]`, server] as const,
      ),
    ] as const) {
      if (!isIpv4(value)) return yield* invalid(prop, `${value} is not an IPv4 address`);
    }
    const lease = dhcp.leaseSeconds ?? 86_400;
    if (!Number.isInteger(lease) || lease < 60) {
      return yield* invalid(
        "dhcp.leaseSeconds",
        `${lease} is not a whole number of seconds, 60 or more`,
      );
    }
  }
  return props;
});

const specOf = (props: NetworkProps): NetworkSpec => {
  const [gateway, prefix = ""] = Str.split("/")(props.address);
  return {
    name: props.name,
    vlan: props.vlan,
    gateway,
    prefixLength: Number(prefix),
    dhcp:
      props.dhcp === undefined
        ? undefined
        : {
            start: props.dhcp.start,
            stop: props.dhcp.stop,
            leaseSeconds: props.dhcp.leaseSeconds ?? 86_400,
            dnsServers: props.dhcp.dnsServers ?? [],
            domain: props.dhcp.domain,
          },
    mdns: props.mdns ?? false,
  };
};

const comparable = (spec: NetworkSpec) => ({
  name: spec.name,
  vlan: spec.vlan,
  gateway: spec.gateway,
  prefixLength: spec.prefixLength,
  dhcp: spec.dhcp,
  mdns: spec.mdns,
});

export const networkKind: ObjectKind<NetworkProps, NetworkSpec, NetworkAttributes> = {
  resourceType: "UniFi.Network",
  noun: "network",
  collection: (router) => router.networks,
  validate,
  key: (props) => props.name,
  keyOf: (stored) => stored.name,
  replacements: () => [],
  deleteFirst: false,
  spec: (_router, props) => Effect.succeed(specOf(props)),
  same: (stored, wanted) => Equal.equals(comparable(stored), comparable(wanted)),
  attributes: (stored) => ({ id: stored.id, name: stored.name, vlan: stored.vlan }),
  remove: (router, stored) => router.networks.remove(stored.id),
};

export const NetworkProvider = Provider.effect(
  Network,
  Effect.gen(function* () {
    const router = yield* Router;
    return Network.Provider.of(lifecycle(networkKind)(router));
  }),
);
