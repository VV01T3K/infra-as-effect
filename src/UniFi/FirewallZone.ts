// UniFi.FirewallZone: a firewall zone and the networks in it. The router's own zones (Internal, External, Gateway,
// ...) can be declared too, to set their networks: they are never created or deleted.
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Str from "effect/String";
import { InvalidUniFiProps } from "./Errors.ts";
import {
  idByName,
  lifecycle,
  type ObjectAttributes,
  type ObjectKind,
  type ObjectProps,
  sorted,
} from "./Object.ts";
import type { Providers } from "./Providers.ts";
import { Router, type ZoneSpec } from "./Router.ts";

export interface FirewallZoneProps extends ObjectProps {
  /** Its name, which finds it before the first deploy and by which policies name it. */
  readonly name: string;
  /**
   * The networks in the zone, by name (`Network(...).name`). A network is in one zone only: adding it here takes it
   * out of its last one; one taken out of here goes back to Internal.
   */
  readonly networks: ReadonlyArray<string>;
}

export interface FirewallZoneAttributes extends ObjectAttributes {
  readonly name: string;
}

/**
 * A firewall zone. One that exists before the first deploy is taken over only with `adopt(true)` or `--adopt`.
 * Removing the resource deletes the zone, unless it is one of the router's own; the router refuses while a policy
 * uses it.
 *
 * @example
 * ```typescript
 * const zone = yield* UniFi.FirewallZone("infra-zone", { name: "Infra", networks: [infra.name] });
 * ```
 */
export interface FirewallZone extends Resource<
  "UniFi.FirewallZone",
  FirewallZoneProps,
  FirewallZoneAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const FirewallZone = Resource<FirewallZone>("UniFi.FirewallZone");

const validate = Effect.fnUntraced(function* (props: FirewallZoneProps) {
  if (Str.trim(props.name) === "") {
    return yield* InvalidUniFiProps.make({
      resourceType: "UniFi.FirewallZone",
      prop: "name",
      reason: "is empty",
    });
  }
  return props;
});

const comparable = (spec: ZoneSpec) => ({ name: spec.name, networkIds: sorted(spec.networkIds) });

export const zoneKind: ObjectKind<FirewallZoneProps, ZoneSpec, FirewallZoneAttributes> = {
  resourceType: "UniFi.FirewallZone",
  noun: "firewall zone",
  collection: (router) => router.zones,
  validate,
  key: (props) => props.name,
  keyOf: (stored) => stored.name,
  replacements: () => [],
  deleteFirst: false,
  spec: (router, props) =>
    Effect.forEach(
      Arr.dedupe(props.networks),
      idByName({ noun: "network", collection: router.networks }),
      {
        concurrency: 1,
      },
    ).pipe(Effect.map((networkIds) => ({ name: props.name, networkIds }))),
  same: (stored, wanted) => Equal.equals(comparable(stored), comparable(wanted)),
  attributes: (stored) => ({ id: stored.id, name: stored.name }),
  remove: (router, stored) => router.zones.remove(stored.id),
};

export const FirewallZoneProvider = Provider.effect(
  FirewallZone,
  Effect.gen(function* () {
    const router = yield* Router;
    return FirewallZone.Provider.of(lifecycle(zoneKind)(router));
  }),
);
