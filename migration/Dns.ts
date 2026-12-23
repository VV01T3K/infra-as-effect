// One-time, for the switch-over (migration/README.md); deleted with this folder once it is done.
import * as Allowed from "@distilled.cloud/technitium/allowed";
import * as Apps from "@distilled.cloud/technitium/apps";
import * as Blocked from "@distilled.cloud/technitium/blocked";
import * as Settings from "@distilled.cloud/technitium/settings";
import * as Zones from "@distilled.cloud/technitium/zones";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Formatter from "effect/Formatter";
import * as Str from "effect/String";
import { type LabRecord, labRecords } from "../src/Dns/Records.ts";
import * as Live from "../src/Lab/Live.ts";
import { type NodeError, session, type Session } from "../src/providers/Technitium/Client.ts";

/** What the new DNS serves (`Lab.Dns`). */
export interface NewDns {
  readonly records: ReadonlyArray<LabRecord>;
  readonly blocklists: ReadonlyArray<string>;
  readonly allowed: ReadonlyArray<string>;
}

/** The new lab's, from its inventory. */
export const newDns = Effect.gen(function* () {
  // Any CA: names don't depend on the one the services' certificates come from.
  const records = yield* labRecords(Live.inventory(Live.router.ca), "zoltan");
  const wanted: NewDns = { records, ...Live.dns };
  return wanted;
});

/** What the old DNS has and the new one won't, one line each. */
export interface Comparison {
  /** Known, each with why. */
  readonly expected: ReadonlyArray<string>;
  /** For the owner: into the inventory (`src/Lab/Live.ts`), or not needed any more. */
  readonly unexpected: ReadonlyArray<string>;
}

/** The old lab's names that go on purpose. */
export const retired: Readonly<Record<string, string>> = {
  "lab.wsiwiec.com": "nothing is served at the domain itself",
  "*.lab.wsiwiec.com": "a name works only once it is in the inventory",
  "arcane.lab.wsiwiec.com": "Arcane is retired",
  "cliproxy.lab.wsiwiec.com": "CLIProxyAPI isn't in the new lab",
  "proxmox.raw.lab.wsiwiec.com": "an old name of kestrel",
  "s3.lab.wsiwiec.com": "RustFS is retired",
  "s3-console.lab.wsiwiec.com": "RustFS is retired",
};

/** Types DNSSEC and zones keep themselves. */
const kept = ["SOA", "DNSKEY", "RRSIG", "NSEC", "NSEC3", "NSEC3PARAM"];

type ServerRecord = Zones.GetRecordsResponseRecordsItem;

/** Whether the server made the record itself, with the zone or the cluster. */
const isServers = (zone: string, { name, type, rData }: ServerRecord) =>
  Arr.contains(kept, type) ||
  (name === zone && (type === "NS" || (type === "FWD" && rData.forwarder === "this-server"))) ||
  // The certificate of a node's web service.
  (type === "TLSA" && Str.startsWith("_53443._tcp.")(name));

const valueOf = ({ rData }: ServerRecord) =>
  rData.ipAddress ?? rData.cname ?? Formatter.formatJson(rData);

const oldRecords = Effect.fnUntraced(function* (api: Session) {
  const { zones = [] } = yield* api.call("listing the zones", Zones.listZones({}));
  const found = yield* Effect.forEach(
    Arr.filter(zones, (zone) => zone.internal !== true && zone.type !== "Catalog"),
    ({ name: zone = "" }) =>
      api
        .call(
          `reading the records of ${zone}`,
          Zones.getRecords({ zone, domain: zone, listZone: true }),
        )
        .pipe(
          Effect.map(({ records = [] }) =>
            Arr.filter(records, (record) => !isServers(zone, record)),
          ),
        ),
    { concurrency: 1 },
  );
  return Arr.flatten(found);
});

/** Every domain of a list the API browses one level at a time: each is a zone, with a SOA record. */
const domainsBelow = (
  list: (domain: string) => Effect.Effect<Allowed.ListAllowedZonesResponse, NodeError>,
  domain = "",
): Effect.Effect<ReadonlyArray<string>, NodeError> =>
  list(domain).pipe(
    Effect.flatMap(({ records, zones }) =>
      Effect.forEach(zones, (zone) => domainsBelow(list, zone), { concurrency: 1 }).pipe(
        Effect.map((below) => [
          ...Arr.flatMap(records, ({ name, type }) => (type === "SOA" ? [name] : [])),
          ...Arr.flatten(below),
        ]),
      ),
    ),
  );

/**
 * Compares what the old DNS server at `url` has with what the new one will: every record of every zone, the domains it
 * allows or blocks by name, its blocklists, forwarders and apps. Only reads.
 */
export const compareDns = Effect.fn("Migration.compareDns")(function* (
  url: string,
  wanted: NewDns,
) {
  const api = yield* session(url);
  const records = yield* oldRecords(api);
  const allowed = yield* domainsBelow((domain) =>
    api.call("listing the allowed domains", Allowed.listAllowedZones({ domain })),
  );
  const blocked = yield* domainsBelow((domain) =>
    api.call("listing the blocked domains", Blocked.listBlockedZones({ domain })),
  );
  const settings = yield* api.call("reading the settings", Settings.getDnsSettings({}));
  const { apps = [] } = yield* api.call("listing the apps", Apps.listApps({}));

  const names = Arr.map(records, (record) => {
    const name = Str.toLowerCase(record.name);
    const value = valueOf(record);
    const now = Arr.filter(wanted.records, (to) => `${to.name}.${to.zone}` === name);
    const same = Arr.some(now, (to) => to.type === record.type && to.value === value);
    const line = `${name} ${record.type} ${value}`;
    if (same) return { expected: [], unexpected: [] };
    if (Arr.isReadonlyArrayNonEmpty(now)) {
      const becomes = Arr.join(
        Arr.map(now, (to) => `${to.type} ${to.value}`),
        ", ",
      );
      return { expected: [], unexpected: [`${line} (becomes ${becomes})`] };
    }
    const why = retired[name];
    return why === undefined
      ? { expected: [], unexpected: [line] }
      : { expected: [`${line} (${why})`], unexpected: [] };
  });
  const comparison: Comparison = {
    expected: Arr.flatMap(names, ({ expected }) => expected),
    unexpected: [
      ...Arr.flatMap(names, ({ unexpected }) => unexpected),
      ...Arr.map(Arr.difference(allowed, wanted.allowed), (domain) => `allowed: ${domain}`),
      ...Arr.map(blocked, (domain) => `blocked: ${domain}`),
      ...Arr.map(
        Arr.difference(settings.blockListUrls ?? [], wanted.blocklists),
        (list) => `blocklist: ${list}`,
      ),
      ...Arr.map(settings.forwarders ?? [], (forwarder) => `forwarder: ${forwarder}`),
      ...Arr.map(apps, ({ name = "" }) => `app: ${name}`),
    ],
  };
  return comparison;
}, Effect.scoped);
