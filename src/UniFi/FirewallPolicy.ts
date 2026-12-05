// UniFi.FirewallPolicy: a zone-based firewall policy: traffic from one zone to another, allowed or blocked.
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Str from "effect/String";
import { InvalidUniFiProps } from "./Errors.ts";
import {
  idByName,
  isIpv4,
  lifecycle,
  type ObjectAttributes,
  type ObjectKind,
  type ObjectProps,
  sorted,
} from "./Object.ts";
import type { Providers } from "./Providers.ts";
import { type PolicySpec, Router } from "./Router.ts";

export interface PolicyEndpoint {
  /** The zone, by name: `FirewallZone(...).name`, or one of the router's own (`Internal`, `External`, ...). */
  readonly zone: string;
  /** IPv4 addresses in the zone; none: any. */
  readonly addresses?: ReadonlyArray<string>;
}

export interface FirewallPolicyProps extends ObjectProps {
  /** Its name, which finds it before the first deploy. */
  readonly name: string;
  readonly action: "allow" | "block";
  /**
   * With `allow`: also let the answers back, which a zone that may not start connections into the other needs.
   * @default true
   */
  readonly allowReturnTraffic?: boolean;
  /** @default "all" */
  readonly protocol?: "all" | "tcp" | "udp";
  readonly source: PolicyEndpoint;
  readonly destination: PolicyEndpoint & {
    /** Destination ports; none: any. */
    readonly ports?: ReadonlyArray<number>;
  };
}

export interface FirewallPolicyAttributes extends ObjectAttributes {
  readonly name: string;
}

/**
 * A firewall policy between two zones. One that exists before the first deploy (found by `name`, or `id`) is taken
 * over only with `adopt(true)` or `--adopt`; the router's own policies are never deleted. Matching the policy sets
 * besides addresses and ports (applications, regions, MAC addresses, schedules) is not modelled: an update sets the
 * policy to exactly what the props say.
 *
 * @example
 * ```typescript
 * yield* UniFi.FirewallPolicy("internal-to-infra", {
 *   name: "Allow Internal to Infra",
 *   action: "allow",
 *   source: { zone: "Internal" },
 *   destination: { zone: infraZone.name },
 * });
 * ```
 */
export interface FirewallPolicy extends Resource<
  "UniFi.FirewallPolicy",
  FirewallPolicyProps,
  FirewallPolicyAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const FirewallPolicy = Resource<FirewallPolicy>("UniFi.FirewallPolicy");

const invalid = (prop: string, reason: string) =>
  InvalidUniFiProps.make({ resourceType: "UniFi.FirewallPolicy", prop, reason });

const validate = Effect.fnUntraced(function* (props: FirewallPolicyProps) {
  if (Str.trim(props.name) === "") return yield* invalid("name", "is empty");
  for (const [side, endpoint] of [
    ["source", props.source],
    ["destination", props.destination],
  ] as const) {
    if (Str.trim(endpoint.zone) === "") return yield* invalid(`${side}.zone`, "is empty");
    for (const address of endpoint.addresses ?? []) {
      if (!isIpv4(address)) {
        return yield* invalid(`${side}.addresses`, `${address} is not an IPv4 address`);
      }
    }
  }
  for (const port of props.destination.ports ?? []) {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      return yield* invalid("destination.ports", `${port} is not a port`);
    }
  }
  if ((props.destination.ports ?? []).length > 0 && (props.protocol ?? "all") === "all") {
    return yield* invalid("protocol", "ports need tcp or udp");
  }
  return props;
});

const comparable = (spec: PolicySpec) => ({
  name: spec.name,
  unmodelled: sorted(spec.unmodelled ?? []),
  action: spec.action,
  allowReturnTraffic: spec.action === "allow" && spec.allowReturnTraffic,
  protocol: spec.protocol,
  source: { zoneId: spec.source.zoneId, addresses: sorted(spec.source.addresses) },
  destination: {
    zoneId: spec.destination.zoneId,
    addresses: sorted(spec.destination.addresses),
    ports: sorted(spec.destination.ports),
  },
});

export const policyKind: ObjectKind<FirewallPolicyProps, PolicySpec, FirewallPolicyAttributes> = {
  resourceType: "UniFi.FirewallPolicy",
  noun: "firewall policy",
  collection: (router) => router.policies,
  validate,
  key: (props) => props.name,
  keyOf: (stored) => stored.name,
  replacements: () => [],
  deleteFirst: false,
  spec: (router, props) =>
    Effect.all(
      [
        idByName({ noun: "firewall zone", collection: router.zones })(props.source.zone),
        idByName({ noun: "firewall zone", collection: router.zones })(props.destination.zone),
      ],
      { concurrency: 1 },
    ).pipe(
      Effect.map(([sourceZone, destinationZone]): PolicySpec => ({
        name: props.name,
        action: props.action,
        allowReturnTraffic: props.action === "allow" && (props.allowReturnTraffic ?? true),
        protocol: props.protocol ?? "all",
        source: { zoneId: sourceZone, addresses: props.source.addresses ?? [] },
        destination: {
          zoneId: destinationZone,
          addresses: props.destination.addresses ?? [],
          ports: props.destination.ports ?? [],
        },
      })),
    ),
  same: (stored, wanted) => Equal.equals(comparable(stored), comparable(wanted)),
  attributes: (stored) => ({ id: stored.id, name: stored.name }),
  remove: (router, stored) => router.policies.remove(stored.id),
};

export const FirewallPolicyProvider = Provider.effect(
  FirewallPolicy,
  Effect.gen(function* () {
    const router = yield* Router;
    return FirewallPolicy.Provider.of(lifecycle(policyKind)(router));
  }),
);
