// The lab's DNS names, from the inventory: nothing is written by hand (docs/decisions.md, "DNS").
import type { Input } from "alchemy/Input";
import * as Namespace from "alchemy/Namespace";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Inventory from "../Inventory.ts";
import * as Technitium from "../providers/Technitium/index.ts";

/** One record the lab's DNS answers. */
export interface LabRecord {
  readonly zone: string;
  /** Relative to the zone. */
  readonly name: string;
  readonly type: "A" | "CNAME";
  /** An IPv4 address for `A`, a DNS name for `CNAME`. */
  readonly value: string;
}

const pointingAt = (zone: string, name: string, address: string): LabRecord => ({
  zone,
  name,
  type: Inventory.isIpv4(address) ? "A" : "CNAME",
  value: address,
});

/**
 * Every record of the lab, sorted, or every problem found: in the LAN domain, each host at its address, and each
 * route at `proxy`'s; in the public domain, each public route at `proxy`'s too, so the lab's own devices reach the
 * proxy directly. A host and a route of the same name, or a host's name that is no DNS label, can't work.
 */
export const labRecords = Effect.fn("Dns.labRecords")(function* <
  HostName extends string,
  BackendName extends string,
  RouteName extends string,
>(checked: Inventory.Checked<HostName, BackendName, RouteName>, proxy: NoInfer<HostName>) {
  const { inventory } = checked;
  const routes = yield* Inventory.routes(checked);
  const hosts: ReadonlyArray<readonly [string, Inventory.Host]> = Record.toEntries(inventory.hosts);
  const problems = [
    ...Arr.flatMap(hosts, ([name]) =>
      Inventory.isLabel(name)
        ? []
        : [{ route: `hosts.${name}`, problem: `"${name}" is not a DNS label` }],
    ),
    ...Arr.flatMap(routes, (route) =>
      route.exposure === "lan" && Arr.some(hosts, ([name]) => name === route.name)
        ? [{ route: route.name, problem: `"${route.name}" is also a host's name` }]
        : [],
    ),
  ];
  if (Arr.isArrayNonEmpty(problems)) return yield* Inventory.InvalidRoutes.make({ problems });
  // A key of `hosts` by its type, so always there; the rule takes the key type for an enum.
  // oxlint-disable-next-line typescript/no-unsafe-enum-assignment
  const proxyAddress = inventory.hosts[proxy].address;
  return Arr.sortWith(
    [
      ...Arr.map(hosts, ([name, host]) => pointingAt(inventory.domains.lan, name, host.address)),
      ...Arr.map(routes, (route) => pointingAt(route.domain, route.name, proxyAddress)),
    ],
    (record: LabRecord) => `${record.zone} ${record.name}`,
    Order.String,
  );
});

/**
 * The lab's zones on the cluster, and every record of {@link labRecords}: the LAN domain as a primary zone (the
 * cluster answers every name in it), the public domain as a forwarder (the cluster answers its routes, the internet
 * the rest). A record no longer in the inventory goes with the next deploy.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const LabDns = <
  HostName extends string,
  BackendName extends string,
  RouteName extends string,
>(
  id: string,
  props: {
    readonly cluster: Input<Technitium.ClusterAttributes>;
    readonly inventory: Inventory.Checked<HostName, BackendName, RouteName>;
    /** The host whose proxy (Traefik) serves every route. */
    readonly proxy: NoInfer<HostName>;
  },
) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const { cluster, inventory } = props;
      const records = yield* labRecords(inventory, props.proxy);
      const { domains } = inventory.inventory;
      const zones = {
        lan: yield* Technitium.Zone("lan", { cluster, name: domains.lan, type: "Primary" }),
        public: yield* Technitium.Zone("public", {
          cluster,
          name: domains.public,
          type: "Forwarder",
        }),
      };
      yield* Effect.forEach(
        records,
        (record) => {
          const which = record.zone === domains.lan ? "lan" : "public";
          // The zone's own name: the record waits for its zone.
          return Technitium.Record(`${which}-${record.name}`, {
            cluster,
            ...record,
            zone: zones[which].name,
          });
        },
        { concurrency: 1, discard: true },
      );
      return records;
    }),
  );
