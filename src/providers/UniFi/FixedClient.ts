import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Predicate from "effect/Predicate";
import * as Str from "effect/String";
import { InvalidUniFiProps } from "./Errors.ts";
import {
  idByName,
  isIpv4,
  lifecycle,
  type ObjectAttributes,
  type ObjectKind,
  type ObjectProps,
} from "./Object.ts";
import type { Providers } from "./Providers.ts";
import { type ClientSpec, Router } from "./Router.ts";

export interface FixedClientProps extends ObjectProps {
  /** Its MAC address, which finds it; any case, colon-separated. A new one replaces the resource. */
  readonly mac: string;
  /** The name the router shows. */
  readonly name: string;
  /** The address DHCP always gives it. */
  readonly address: string;
  /** The network the address is in, by name (`Network(...).name`). */
  readonly network: string;
}

export interface FixedClientAttributes extends ObjectAttributes {
  readonly mac: string;
  readonly name: string;
  readonly address: string;
}

/**
 * A fixed address and name for a device, by its MAC. The router keeps a client for every device it has seen, so one
 * usually exists and must be adopted. Removing the resource removes the name and address; the client stays.
 *
 * @example
 * ```typescript
 * yield* UniFi.FixedClient("torus", {
 *   mac: "aa:bb:cc:dd:ee:01",
 *   name: "torus",
 *   address: "10.1.0.10",
 *   network: management.name,
 * });
 * ```
 */
export interface FixedClient extends Resource<
  "UniFi.FixedClient",
  FixedClientProps,
  FixedClientAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const FixedClient = Resource<FixedClient>("UniFi.FixedClient");

const invalid = (prop: string, reason: string) =>
  InvalidUniFiProps.make({ resourceType: "UniFi.FixedClient", prop, reason });

const validate = Effect.fnUntraced(function* (props: FixedClientProps) {
  const mac = Str.toLowerCase(props.mac);
  if (!/^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/.test(mac)) {
    return yield* invalid("mac", `${props.mac} is not a MAC address (aa:bb:cc:dd:ee:ff)`);
  }
  if (!isIpv4(props.address))
    return yield* invalid("address", `${props.address} is not an IPv4 address`);
  if (Str.trim(props.network) === "") return yield* invalid("network", "is empty");
  return { ...props, mac };
});

const comparable = (spec: ClientSpec) => ({
  mac: spec.mac,
  name: spec.name,
  fixedIp: spec.fixedIp,
  networkId: spec.networkId,
});

export const clientKind: ObjectKind<FixedClientProps, ClientSpec, FixedClientAttributes> = {
  resourceType: "UniFi.FixedClient",
  noun: "client",
  collection: (router) => router.clients,
  validate,
  key: (props) => props.mac,
  keyOf: (stored) => stored.mac,
  replacements: (output, props) =>
    output.mac === props.mac ? [] : [`mac: ${output.mac} -> ${props.mac}`],
  knownReplacements: (output, news) => {
    const mac = Predicate.hasProperty(news, "mac") ? news.mac : undefined;
    return typeof mac === "string" && Str.toLowerCase(mac) !== output.mac
      ? [`mac: ${output.mac} -> ${Str.toLowerCase(mac)}`]
      : [];
  },
  // The new client takes the old one's fixed address: the old one gives it up first.
  deleteFirst: true,
  spec: (router, props) =>
    idByName({ noun: "network", collection: router.networks })(props.network).pipe(
      Effect.map((networkId): ClientSpec => ({
        mac: props.mac,
        name: props.name,
        fixedIp: props.address,
        networkId,
      })),
    ),
  same: (stored, wanted) => Equal.equals(comparable(stored), comparable(wanted)),
  attributes: (stored) => ({
    id: stored.id,
    mac: stored.mac,
    name: stored.name,
    address: stored.fixedIp ?? "",
  }),
  remove: (router, stored) =>
    router.clients
      .update(stored.id, { mac: stored.mac, name: "", fixedIp: undefined, networkId: undefined })
      .pipe(Effect.asVoid),
};

export const FixedClientProvider = Provider.effect(
  FixedClient,
  Effect.gen(function* () {
    const router = yield* Router;
    return FixedClient.Provider.of(lifecycle(clientKind)(router));
  }),
);
