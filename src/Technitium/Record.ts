// Technitium.Record: one record in a zone the cluster serves.
import * as Zones from "@distilled.cloud/technitium/zones";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import type { Requirements, Session } from "./Client.ts";
import type { ClusterAttributes } from "./Cluster.ts";
import { InvalidTechnitiumProps } from "./Errors.ts";
import { onPrimary, primaryKnown } from "./Primary.ts";
import type { Providers } from "./Providers.ts";
import { observeZone } from "./Zone.ts";

export type RecordType = "A" | "AAAA" | "CNAME";

export interface RecordProps {
  /** The cluster that serves the zone. */
  cluster: ClusterAttributes;
  /** The zone the record is in. */
  zone: string;
  /** The name relative to the zone: `@` is the zone itself, `*` every name below it without records of its own. */
  name: string;
  type: RecordType;
  /** An address for `A` and `AAAA` (as Technitium writes it: `2001:db8::1`), a domain name for `CNAME`. */
  value: string;
  /** Seconds; 3600 when not set. */
  ttl?: number;
}

export interface RecordAttributes {
  zone: string;
  /** The record's full name. */
  fqdn: string;
  type: RecordType;
  value: string;
  ttl: number;
}

/**
 * A record in a zone of the cluster, written on the primary; the secondaries copy the zone from it. A name may
 * hold several `A` or `AAAA` records, one resource each. Changing the zone, name, type or value replaces the record;
 * the TTL changes in place. A record that exists before the first deploy is taken over only with `adopt(true)` or
 * `--adopt`. Removing the resource deletes the record.
 *
 * @example
 * ```typescript
 * yield* Technitium.Record("www", { cluster: dns, zone: "lab.example.com", name: "www", type: "A", value: "10.0.0.80" });
 * ```
 */
export interface Record extends Resource<
  "Technitium.Record",
  RecordProps,
  RecordAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const Record = Resource<Record>("Technitium.Record");

const defaultTtl = 3600;

const invalid = (prop: string, reason: string) =>
  InvalidTechnitiumProps.make({ resourceType: "Technitium.Record", prop, reason });

const validate = Effect.fnUntraced(function* (props: RecordProps) {
  const zone = Str.toLowerCase(props.zone);
  const name = Str.toLowerCase(props.name);
  if (!/^(@|\*|(\*\.)?[a-z0-9_-]+(\.[a-z0-9_-]+)*)$/.test(name)) {
    return yield* invalid("name", `${props.name} is not a name relative to the zone`);
  }
  const ttl = props.ttl ?? defaultTtl;
  if (!Number.isInteger(ttl) || ttl < 0)
    return yield* invalid("ttl", `${ttl} is not a number of seconds`);
  if (props.type === "CNAME" && Str.endsWith(".")(props.value)) {
    return yield* invalid("value", "write the domain without the final dot");
  }
  const attributes: RecordAttributes = {
    zone,
    fqdn: name === "@" ? zone : `${name}.${zone}`,
    type: props.type,
    value: props.type === "CNAME" ? Str.toLowerCase(props.value) : props.value,
    ttl,
  };
  return attributes;
});

/** The value field Technitium names for the type. */
const valueField = (record: Pick<RecordAttributes, "type" | "value">) =>
  record.type === "CNAME" ? { cname: record.value } : { ipAddress: record.value };

/** The record's TTL on the node; `undefined` when the node has no such record (or no such zone). */
const observeRecord = Effect.fnUntraced(function* (api: Session, record: RecordAttributes) {
  // A zone that does not exist has no records; asking for them would fail.
  const zone = yield* observeZone(api, record.zone);
  if (zone === undefined) return undefined;
  const found = yield* api.call(
    `reading the records of ${record.fqdn}`,
    Zones.getRecords({ zone: record.zone, domain: record.fqdn }),
  );
  const match = Arr.findFirst(found.records ?? [], (item) => {
    const value = record.type === "CNAME" ? item.rData.cname : item.rData.ipAddress;
    return (
      Str.toLowerCase(item.name) === record.fqdn &&
      item.type === record.type &&
      (record.type === "CNAME" ? Str.toLowerCase(value ?? "") : value) === record.value
    );
  });
  return Option.match(match, { onNone: () => undefined, onSome: (item) => ({ ttl: item.ttl }) });
});

export const RecordProvider = Provider.effect(
  Record,
  Effect.gen(function* () {
    // Calls run with the Login and HTTP client the stack provides when it builds the providers.
    const context = yield* Effect.context<Requirements>();
    return Record.Provider.of({
      list: () => Effect.succeed([]),
      stables: ["zone", "fqdn", "type", "value"],

      read: Effect.fn(function* ({ olds, output }) {
        const record = yield* validate(olds);
        const observed = yield* onPrimary(olds.cluster, (api) => observeRecord(api, record));
        if (observed === undefined) return undefined;
        const attributes: RecordAttributes = { ...record, ttl: observed.ttl };
        return output === undefined ? Unowned(attributes) : attributes;
      }, Effect.provideContext(context)),

      diff: Effect.fn(function* ({ olds, news, output }) {
        if (!isResolved(news)) return undefined;
        const record = yield* validate(news);
        const before = output ?? (yield* validate(olds));
        if (
          before.zone !== record.zone ||
          before.fqdn !== record.fqdn ||
          before.type !== record.type ||
          before.value !== record.value
        ) {
          // A name holds one CNAME: the old one goes first.
          return record.type === "CNAME" || before.type === "CNAME"
            ? ({ action: "replace", deleteFirst: true } as const)
            : ({ action: "replace" } as const);
        }
        // The cluster changes in this deploy: its primary is read when this applies.
        if (!primaryKnown(news.cluster))
          return { action: "update" as const, stables: ["zone", "fqdn", "type", "value"] };
        const observed = yield* onPrimary(news.cluster, (api) => observeRecord(api, record));
        return observed?.ttl === record.ttl
          ? ({ action: "noop" } as const)
          : { action: "update" as const, stables: ["zone", "fqdn", "type", "value"] };
      }, Effect.provideContext(context)),

      reconcile: Effect.fn(function* ({ news, session: progress }) {
        const record = yield* validate(news);
        yield* onPrimary(news.cluster, (api) =>
          Effect.gen(function* () {
            const observed = yield* observeRecord(api, record);
            if (observed === undefined) {
              yield* progress.note(`adding ${record.fqdn} ${record.type} ${record.value}`);
              yield* api.call(
                `adding ${record.fqdn} ${record.type}`,
                Zones.addRecord({
                  zone: record.zone,
                  domain: record.fqdn,
                  type: record.type,
                  ttl: record.ttl,
                  ...valueField(record),
                }),
              );
            } else if (observed.ttl !== record.ttl) {
              yield* api.call(
                `changing the TTL of ${record.fqdn} ${record.type}`,
                Zones.updateRecord({
                  zone: record.zone,
                  domain: record.fqdn,
                  type: record.type,
                  ttl: record.ttl,
                  ...valueField(record),
                }),
              );
            }
          }),
        );
        return record;
      }, Effect.provideContext(context)),

      delete: Effect.fn(function* ({ olds, output, session: progress }) {
        yield* onPrimary(olds.cluster, (api) =>
          Effect.gen(function* () {
            const observed = yield* observeRecord(api, output);
            if (observed === undefined) return;
            yield* progress.note(`deleting ${output.fqdn} ${output.type} ${output.value}`);
            yield* api.call(
              `deleting ${output.fqdn} ${output.type}`,
              Zones.deleteRecord({
                zone: output.zone,
                domain: output.fqdn,
                type: output.type,
                // A name holds one CNAME: Technitium takes no value for it.
                ...(output.type === "CNAME" ? {} : { ipAddress: output.value }),
              }),
            );
          }),
        );
      }, Effect.provideContext(context)),
    });
  }),
);
