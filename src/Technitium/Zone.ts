// Technitium.Zone: a zone the cluster serves, in the cluster's catalog so that every node has it.
import * as Zones from "@distilled.cloud/technitium/zones";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Str from "effect/String";
import type { Requirements, Session } from "./Client.ts";
import { type ClusterAttributes, catalogOf } from "./Cluster.ts";
import { InvalidTechnitiumProps, ZoneTypeConflict } from "./Errors.ts";
import { onPrimary, primaryKnown } from "./Primary.ts";
import type { Providers } from "./Providers.ts";

export type ZoneType = "Primary" | "Forwarder";

export interface ZoneProps {
  /** The cluster that serves the zone. */
  cluster: ClusterAttributes;
  /** The zone's domain, such as `example.com`. */
  name: string;
  /**
   * `Primary`: the cluster answers every name in the zone. `Forwarder`, for split DNS: the cluster answers the names
   * its records give, and looks up every other name of the zone as usual (Technitium's forwarder `this-server`).
   * Changing it replaces the zone.
   */
  type: ZoneType;
}

export interface ZoneAttributes {
  name: string;
  type: ZoneType;
}

/**
 * A zone on the cluster's primary, listed in the cluster's catalog: the secondaries copy it, and its records, from
 * there. A zone that exists before the first deploy is taken over only with `adopt(true)` or `--adopt`. Removing the
 * resource deletes the zone, with every record in it, from every node.
 *
 * @example
 * ```typescript
 * // Split DNS: the cluster answers shop.example.com itself, and the rest of example.com from the internet.
 * yield* Technitium.Zone("public", { cluster: dns, name: "example.com", type: "Forwarder" });
 * ```
 */
export interface Zone extends Resource<
  "Technitium.Zone",
  ZoneProps,
  ZoneAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const Zone = Resource<Zone>("Technitium.Zone");

const validate = Effect.fnUntraced(function* (props: ZoneProps) {
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(props.name)) {
    return yield* InvalidTechnitiumProps.make({
      resourceType: "Technitium.Zone",
      prop: "name",
      reason: `${props.name} is not a domain name`,
    });
  }
  return { ...props, name: Str.toLowerCase(props.name) };
});

interface Observed {
  readonly type: string;
  readonly catalog: string | undefined;
  /** For a Forwarder zone: where its apex forwards the names the zone has no records for. */
  readonly forwarders: ReadonlyArray<{ readonly forwarder: string; readonly disabled: boolean }>;
}

/** A split-DNS zone's apex forwards to this server's own resolver, and nowhere else. */
const splitForwarder = "this-server";

/** Whether the zone on the node is the one the props describe. */
const matches = (observed: Observed, props: ZoneProps) =>
  observed.type === props.type &&
  observed.catalog === catalogOf(props.cluster.domain) &&
  (props.type !== "Forwarder" ||
    (observed.forwarders.length === 1 &&
      observed.forwarders[0]?.forwarder === splitForwarder &&
      !observed.forwarders[0].disabled));

/** The zone as the node has it; `undefined` when the node has no zone of that name. */
export const observeZone = Effect.fnUntraced(function* (api: Session, name: string) {
  const listed = yield* api.call("listing the zones", Zones.listZones({}));
  const zone = Arr.findFirst(listed.zones ?? [], (item) => item.name === name);
  if (Option.isNone(zone)) return undefined;
  const forwarders =
    zone.value.type === "Forwarder"
      ? Arr.filterMap(
          (yield* api.call(
            `reading the forwarders of zone ${name}`,
            Zones.getRecords({ zone: name, domain: name }),
          )).records ?? [],
          (record) =>
            record.type === "FWD" && Str.toLowerCase(record.name) === name
              ? Result.succeed({
                  forwarder: record.rData.forwarder ?? "",
                  disabled: record.disabled,
                })
              : Result.failVoid,
        )
      : [];
  const observed: Observed = {
    forwarders,
    type: zone.value.type ?? "",
    // In the answer, but not in the client's type.
    catalog:
      Predicate.hasProperty(zone.value, "catalog") && typeof zone.value.catalog === "string"
        ? zone.value.catalog
        : undefined,
  };
  return observed;
});

const attributesOf = (props: ZoneProps): ZoneAttributes => ({ name: props.name, type: props.type });

export const ZoneProvider = Provider.effect(
  Zone,
  Effect.gen(function* () {
    // Calls run with the Login and HTTP client the stack provides when it builds the providers.
    const context = yield* Effect.context<Requirements>();
    return Zone.Provider.of({
      list: () => Effect.succeed([]),
      stables: ["name", "type"],

      read: Effect.fn(function* ({ olds, output }) {
        const props = yield* validate(olds);
        const observed = yield* onPrimary(props.cluster, (api) => observeZone(api, props.name));
        if (observed === undefined) return undefined;
        const attributes = attributesOf(props);
        return output === undefined ? Unowned(attributes) : attributes;
      }, Effect.provideContext(context)),

      diff: Effect.fn(function* ({ olds, news, output }) {
        if (!isResolved(news)) return undefined;
        const props = yield* validate(news);
        const before = output ?? (yield* validate(olds));
        if (before.name !== props.name) return { action: "replace" } as const;
        if (before.type !== props.type) return { action: "replace", deleteFirst: true } as const;
        // The cluster changes in this deploy: its primary is read when this applies.
        if (!primaryKnown(props.cluster))
          return { action: "update" as const, stables: ["name", "type"] };
        const observed = yield* onPrimary(props.cluster, (api) => observeZone(api, props.name));
        return observed !== undefined && matches(observed, props)
          ? ({ action: "noop" } as const)
          : { action: "update" as const, stables: ["name", "type"] };
      }, Effect.provideContext(context)),

      reconcile: Effect.fn(function* ({ news, session: progress }) {
        const props = yield* validate(news);
        const catalog = catalogOf(props.cluster.domain);
        yield* onPrimary(props.cluster, (api) =>
          Effect.gen(function* () {
            const observed = yield* observeZone(api, props.name).pipe(
              Effect.filterOrFail(
                (zone) => zone === undefined || zone.type === props.type,
                (zone) =>
                  ZoneTypeConflict.make({
                    zone: props.name,
                    current: zone?.type ?? "",
                    wanted: props.type,
                  }),
              ),
            );
            if (observed === undefined) {
              yield* progress.note(`creating zone ${props.name}`);
              yield* api.call(
                `creating zone ${props.name}`,
                Zones.createZone({
                  zone: props.name,
                  type: props.type,
                  catalog,
                  ...(props.type === "Forwarder"
                    ? { initializeForwarder: true, forwarder: splitForwarder }
                    : {}),
                }),
              );
            } else if (observed.catalog !== catalog) {
              yield* progress.note(`adding zone ${props.name} to the cluster's catalog`);
              yield* api.call(
                `adding zone ${props.name} to the catalog`,
                Zones.setZoneOptions({ zone: props.name, catalog, validateZone: false }),
              );
            }
            if (observed !== undefined && !matches({ ...observed, catalog }, props)) {
              yield* progress.note(`zone ${props.name} forwards to ${splitForwarder} only`);
              yield* api.call(
                `setting the forwarder of zone ${props.name}`,
                Zones.addRecord({
                  zone: props.name,
                  domain: props.name,
                  type: "FWD",
                  // Replaces every FWD record of the apex.
                  overwrite: true,
                  protocol: "Udp",
                  forwarder: splitForwarder,
                }),
              );
            }
          }),
        );
        return attributesOf(props);
      }, Effect.provideContext(context)),

      delete: Effect.fn(function* ({ olds, output, session: progress }) {
        yield* onPrimary(olds.cluster, (api) =>
          Effect.gen(function* () {
            const observed = yield* observeZone(api, output.name);
            if (observed === undefined) return;
            yield* progress.note(`deleting zone ${output.name}`);
            yield* api.call(
              `deleting zone ${output.name}`,
              Zones.deleteZone({ zone: output.name }),
            );
          }),
        );
      }, Effect.provideContext(context)),
    });
  }),
);
