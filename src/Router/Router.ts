import * as Namespace from "alchemy/Namespace";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as UniFi from "../providers/UniFi/index.ts";

/** The zones every UniFi router has: never made or deleted, named by policies as they are. */
export type BuiltInZone = "Internal" | "External" | "Gateway" | "Vpn" | "Hotspot" | "Dmz";

export interface RouterZone<NetworkName extends string> {
  /** Its name on the router. */
  readonly name: string;
  /** The networks in it, by their key in `networks`. */
  readonly networks: ReadonlyArray<NetworkName>;
}

export interface RouterPolicyEndpoint<ZoneName extends string> {
  /** A zone by its key in `zones`, or one of the router's own. */
  readonly zone: ZoneName | BuiltInZone;
  /** IPv4 addresses in the zone; none: any. */
  readonly addresses?: ReadonlyArray<string>;
}

export interface RouterPolicy<ZoneName extends string> extends Omit<
  UniFi.FirewallPolicyProps,
  "source" | "destination"
> {
  readonly source: RouterPolicyEndpoint<ZoneName>;
  readonly destination: RouterPolicyEndpoint<ZoneName> & {
    /** Destination ports; none: any. */
    readonly ports?: ReadonlyArray<number>;
  };
}

export interface RouterPort<NetworkName extends string> extends Omit<
  UniFi.DevicePortProps,
  "device" | "index" | "network"
> {
  /** The untagged network, by its key in `networks`. */
  readonly network: NetworkName;
}

export interface RouterDevice<NetworkName extends string> {
  /** Its MAC address. */
  readonly mac: string;
  /** The ports set here, by number (from 1); the others stay as the router has them. */
  readonly ports: { readonly [index: number]: RouterPort<NetworkName> };
}

export interface RouterClient<NetworkName extends string> {
  readonly mac: string;
  /** The name the router shows. @default its key in `clients` */
  readonly name?: string;
  /** The address DHCP always gives it. */
  readonly address: string;
  /** The network of the address, by its key in `networks`. */
  readonly network: NetworkName;
}

export interface RouterProps<NetworkName extends string, ZoneName extends string> {
  /** By key; the default network is one of them, adopted by its name. */
  readonly networks: { readonly [N in NetworkName]: UniFi.NetworkProps };
  /**
   * By key, as policies name them; `{}` for none. Required, so the zones a policy may name are always the ones
   * declared here, also when the type is written out.
   */
  readonly zones: { readonly [Z in ZoneName]: RouterZone<NoInfer<NetworkName>> };
  readonly policies?: { readonly [key: string]: RouterPolicy<NoInfer<ZoneName>> };
  /** The switches, and the gateway itself, whose ports are set here. */
  readonly devices?: { readonly [key: string]: RouterDevice<NoInfer<NetworkName>> };
  /** Fixed addresses and names, by MAC. */
  readonly clients?: { readonly [key: string]: RouterClient<NoInfer<NetworkName>> };
}

/**
 * The router: its networks with DHCP, firewall zones and policies, switch ports and fixed addresses. Everything else
 * names a network or a zone by its key here, so a port on a network that isn't declared doesn't compile. Objects the
 * router already has are taken over only when adopted (the router is never built from nothing). A network no longer
 * declared stays on the router, with whatever is on it, until it is deleted there by hand; the rest goes.
 *
 * @example
 * ```typescript
 * yield* Router("router", {
 *   networks: {
 *     management: { name: "Default", vlan: 1, address: "10.0.0.1/24" },
 *     infra: { name: "Infra", vlan: 20, address: "10.20.0.1/24", dhcp: { start: "10.20.0.200", stop: "10.20.0.250" } },
 *   },
 *   zones: { infra: { name: "Infra", networks: ["infra"] } },
 *   policies: {
 *     "internal-to-infra": {
 *       name: "Allow Internal to Infra",
 *       action: "allow",
 *       source: { zone: "Internal" },
 *       destination: { zone: "infra" },
 *     },
 *   },
 *   devices: { switch: { mac: "aa:bb:cc:dd:ee:01", ports: { 3: { name: "torus", network: "management" } } } },
 *   clients: { torus: { mac: "aa:bb:cc:dd:ee:10", address: "10.0.0.10", network: "management" } },
 * }).pipe(adopt(true));
 * ```
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const Router = <const NetworkName extends string, const ZoneName extends string = never>(
  id: string,
  props: RouterProps<NetworkName, ZoneName>,
) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const declaredNetworks: ReadonlyArray<readonly [string, UniFi.NetworkProps]> =
        Record.toEntries(props.networks);
      const madeNetworks = yield* Effect.forEach(
        declaredNetworks,
        ([key, network]) =>
          UniFi.Network(`network-${key}`, network).pipe(
            RemovalPolicy.retain(),
            Effect.map((made) => [key, made] as const),
          ),
        { concurrency: "unbounded" },
      );
      const networks = new Map(madeNetworks);
      /** A declared network's name, by its key; the props' type lets no other key through. */
      const networkName = (key: NetworkName) =>
        Option.fromNullishOr(networks.get(key)).pipe(
          Option.map((network) => network.name),
          Option.getOrThrow,
        );

      const declaredZones: ReadonlyArray<readonly [string, RouterZone<NetworkName>]> =
        Record.toEntries(props.zones);
      const madeZones = yield* Effect.forEach(
        declaredZones,
        ([key, zone]) =>
          UniFi.FirewallZone(`zone-${key}`, {
            name: zone.name,
            networks: Arr.map(zone.networks, networkName),
          }).pipe(Effect.map((made) => [key, made.name] as const)),
        { concurrency: "unbounded" },
      );
      const zones = new Map(madeZones);
      /** A zone's name: one declared here by its resource's, the router's own as it is. */
      const zoneName = (zone: ZoneName | BuiltInZone) => zones.get(zone) ?? zone;

      yield* Effect.forEach(
        Record.toEntries(props.policies ?? {}),
        ([key, policy]) =>
          UniFi.FirewallPolicy(`policy-${key}`, {
            ...policy,
            source: { ...policy.source, zone: zoneName(policy.source.zone) },
            destination: { ...policy.destination, zone: zoneName(policy.destination.zone) },
          }),
        { concurrency: "unbounded" },
      );

      yield* Effect.forEach(
        Record.toEntries(props.devices ?? {}),
        ([key, device]) =>
          Effect.forEach(
            Record.toEntries(device.ports),
            ([index, port]) =>
              UniFi.DevicePort(`port-${key}-${index}`, {
                ...port,
                device: device.mac,
                index: Number(index),
                network: networkName(port.network),
              }),
            { concurrency: "unbounded" },
          ),
        { concurrency: "unbounded" },
      );

      yield* Effect.forEach(
        Record.toEntries(props.clients ?? {}),
        ([key, client]) =>
          UniFi.FixedClient(`client-${key}`, {
            mac: client.mac,
            name: client.name ?? key,
            address: client.address,
            network: networkName(client.network),
          }),
        { concurrency: "unbounded" },
      );

      return {
        networks: Record.fromEntries(
          Arr.map(madeNetworks, ([key, network]) => [key, { id: network.id, name: network.name }]),
        ),
      };
    }),
  );
