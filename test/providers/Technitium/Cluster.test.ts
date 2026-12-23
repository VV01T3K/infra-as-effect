/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// Technitium.Cluster and the settings it serves, on two servers in containers.
import { expect } from "bun:test";
import * as Test from "@alchemy.run/test/Bun";
import * as Arr from "effect/Array";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Technitium from "../../../src/providers/Technitium/index.ts";
import { eventually } from "../../fixtures/Docker.ts";
import { actions } from "../../fixtures/Plan.ts";
import * as Nodes from "./nodes.ts";

const password = `test-${SecureRandom.uuidV4Unsafe()}`;
const ca = Deferred.makeUnsafe<string>();

const { test, beforeAll } = Test.make({
  providers: Technitium.providers().pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          Technitium.Credentials,
          Effect.succeed({ username: Nodes.username, password: Redacted.make(password) }),
        ),
        ca.pipe(
          Deferred.await,
          Effect.map(Nodes.requestInit),
          Layer.effect(FetchHttpClient.RequestInit),
        ),
        // Every node here answers once it has started; only the stopped primary never does, so short call/ready
        // timeouts avoid waiting on Linux ARP/SYN timeouts for a stopped container.
        Layer.succeed(Technitium.ClientOptions, { callTimeout: Duration.seconds(2) }),
        Layer.succeed(Technitium.ClusterOptions, {
          readyTimeout: Duration.seconds(1),
          readyPoll: Duration.millis(250),
        }),
      ),
    ),
  ),
});

const fixture = beforeAll(
  Effect.gen(function* () {
    const nodes = yield* Nodes.make("cluster", password);
    yield* Deferred.succeed(ca, nodes.ca);
    return nodes;
  }),
  { timeout: 120_000 },
);

const domain = "c.test.invalid";
/** The domain no blocklist blocks. */
const allowed = "Errors.Example.invalid";

interface Options {
  readonly domain?: string;
  readonly promote?: string;
  /** The address of www.app.test.invalid. */
  readonly www: string;
}

/** The cluster, a zone with a record, a split-DNS zone with a record, a record in the cluster's zone, settings. */
const lab = (nodes: ReadonlyArray<Nodes.Node>, options: Options) =>
  Effect.gen(function* () {
    const dns = yield* Technitium.Cluster("dns", {
      domain: options.domain ?? domain,
      nodes: Arr.map(nodes, (node) => ({ name: node.name, url: node.url, address: node.address })),
      ...(options.promote === undefined ? {} : { promote: options.promote }),
    });
    const app = yield* Technitium.Zone("app", {
      cluster: dns,
      name: "app.test.invalid",
      type: "Primary",
    });
    yield* Technitium.Record("www", {
      cluster: dns,
      zone: app.name,
      name: "www",
      type: "A",
      value: options.www,
    });
    const pub = yield* Technitium.Zone("pub", {
      cluster: dns,
      name: "pub.test.invalid",
      type: "Forwarder",
    });
    yield* Technitium.Record("shop", {
      cluster: dns,
      zone: pub.name,
      name: "shop",
      type: "A",
      value: "192.0.2.20",
    });
    yield* Technitium.Record("router", {
      cluster: dns,
      zone: dns.domain,
      name: "router",
      type: "A",
      value: "192.0.2.1",
    });
    // Dead addresses: nothing here reaches the lab, this computer's resolver or the internet.
    yield* Technitium.Forwarders("forwarders", { cluster: dns, forwarders: ["192.0.2.53"] });
    yield* Technitium.Blocklists("blocklists", {
      cluster: dns,
      urls: ["http://192.0.2.1/blocklist.txt"],
    });
    yield* Technitium.AllowedDomain("allowed", { cluster: dns, domain: allowed });
    return dns;
  });

class Mismatch extends Schema.TaggedError<Mismatch, { readonly brand: unique symbol }>()(
  "Mismatch",
  {
    message: Schema.String,
  },
) {}

/** Waits until `server` answers `expected` for `name`. */
const answers = (server: Nodes.Node, name: string, expected: ReadonlyArray<string>) =>
  eventually(
    Nodes.resolve4(server.address, name).pipe(
      Effect.flatMap((found) =>
        Arr.join(found, ",") === Arr.join(expected, ",")
          ? Effect.void
          : Mismatch.make({
              message: `${server.name} answers ${name} with [${Arr.join(found, ",")}]`,
            }),
      ),
    ),
  );

const ClusterState = Schema.Struct({
  clusterInitialized: Schema.Boolean,
  clusterNodes: Schema.Struct({
    name: Schema.String,
    type: Schema.String,
    state: Schema.String,
  }).pipe(Schema.Array, Schema.optional),
});

const Settings = Schema.Struct({
  forwarders: Schema.String.pipe(Schema.Array, Schema.NullOr),
  blockListUrls: Schema.String.pipe(Schema.Array, Schema.NullOr),
});

/** What a node answers for the allowed domains' zones at a name. */
const AllowedZones = Schema.Struct({
  records: Schema.Array(Schema.Struct({ name: Schema.String, type: Schema.String })),
});

const ZoneList = Schema.Struct({ zones: Schema.Array(Schema.Struct({ name: Schema.String })) });

test.provider(
  "the cluster forms, serves its settings from both nodes, is promoted only on request, takes back an old primary and a rebuilt node, and is removed",
  (stack) =>
    Effect.gen(function* () {
      const nodes = yield* fixture;
      const read = <S extends Schema.Top>(schema: S, node: Nodes.Node, path: string) =>
        nodes.api(node, path).pipe(Effect.flatMap(Schema.decodeUnknownEffect(schema)));
      /** Each node's own type in the cluster, by name; "none" outside one. */
      const roles = (node: Nodes.Node) =>
        read(ClusterState, node, "admin/cluster/state").pipe(
          Effect.map((state) =>
            state.clusterInitialized
              ? Arr.findFirst(state.clusterNodes ?? [], (item) => item.state === "Self").pipe(
                  Option.map((item) => item.type),
                  Option.getOrElse(() => "?"),
                )
              : "none",
          ),
        );
      const hasRoles = (servers: ReadonlyArray<Nodes.Node>, expected: ReadonlyArray<string>) =>
        Effect.forEach(servers, roles, { concurrency: "unbounded" }).pipe(
          Effect.map((found) => expect(found).toEqual([...expected])),
        );
      yield* stack.destroy();

      // Two new servers form the cluster; the first one starts it.
      const started = yield* nodes.startAll(["ns1", "ns2"]);
      const ns1 = yield* Effect.fromOption(Arr.get(started, 0));
      const ns2 = yield* Effect.fromOption(Arr.get(started, 1));
      // A zone of the cluster's domain that exists already is never taken over.
      yield* nodes.api(ns1, "zones/create", { zone: domain, type: "Primary" });
      const taken: unknown = yield* Effect.flip(
        stack.deploy(lab([ns1, ns2], { www: "192.0.2.10" })),
      );
      expect(taken).toBeInstanceOf(Technitium.ClusterZoneExists);
      yield* nodes.api(ns1, "zones/delete", { zone: domain });
      const dns = yield* stack.deploy(lab([ns1, ns2], { www: "192.0.2.10" }));
      expect(dns.primary).toBe("ns1");
      yield* hasRoles([ns1, ns2], ["Primary", "Secondary"]);
      for (const node of [ns1, ns2]) {
        yield* answers(node, "www.app.test.invalid", ["192.0.2.10"]);
        yield* answers(node, "shop.pub.test.invalid", ["192.0.2.20"]);
        yield* answers(node, `router.${domain}`, ["192.0.2.1"]);
      }
      // The secondary takes the primary's server settings.
      yield* eventually(
        read(Settings, ns2, "settings/get").pipe(
          Effect.filterOrFail(
            (settings) =>
              Arr.join(settings.forwarders ?? [], ",") === "192.0.2.53" &&
              Arr.join(settings.blockListUrls ?? [], ",") === "http://192.0.2.1/blocklist.txt",
            (settings) =>
              Mismatch.make({
                message: `ns2 forwards to [${Arr.join(settings.forwarders ?? [], ",")}] and blocks [${Arr.join(settings.blockListUrls ?? [], ",")}]`,
              }),
          ),
        ),
        { within: "180 seconds" },
      );

      /** Whether the node allows the domain. */
      const allows = (node: Nodes.Node) =>
        nodes.api(node, "allowed/list", { domain: allowed }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(AllowedZones)),
          Effect.map((zones) => Arr.some(zones.records, (record) => record.type === "SOA")),
        );
      yield* eventually(
        allows(ns2).pipe(
          Effect.filterOrFail(Boolean, () =>
            Mismatch.make({ message: "ns2 doesn't allow the domain" }),
          ),
        ),
        { within: "180 seconds" },
      );

      // Nothing changed: nothing to do.
      const again = yield* stack.plan(lab([ns1, ns2], { www: "192.0.2.10" }));
      expect(Arr.dedupe(Record.values(actions(again)))).toEqual(["noop"]);

      // The domain never changes.
      const renamed: unknown = yield* Effect.flip(
        stack.plan(lab([ns1, ns2], { domain: "other.test.invalid", www: "192.0.2.10" })),
      );
      expect(renamed).toBeInstanceOf(Technitium.ClusterDomainImmutable);

      // The split-DNS zone forwards elsewhere, set by hand: the plan sees it, and the deploy puts it back.
      yield* nodes.api(ns1, "zones/records/add", {
        zone: "pub.test.invalid",
        domain: "pub.test.invalid",
        type: "FWD",
        overwrite: "true",
        protocol: "Udp",
        forwarder: "192.0.2.53",
      });
      // So is the allowed domain, no longer allowed.
      yield* nodes.api(ns1, "allowed/flush");
      const drifted = yield* stack.plan(lab([ns1, ns2], { www: "192.0.2.10" }));
      expect(actions(drifted)).toMatchObject({
        pub: "update",
        allowed: "update",
        app: "noop",
        dns: "noop",
      });
      yield* stack.deploy(lab([ns1, ns2], { www: "192.0.2.10" }));
      const repaired = yield* stack.plan(lab([ns1, ns2], { www: "192.0.2.10" }));
      expect(Arr.dedupe(Record.values(actions(repaired)))).toEqual(["noop"]);

      // The primary is lost, and stays declared. Without promote nothing takes its place.
      yield* nodes.stop(ns1);
      const unpromoted: unknown = yield* Effect.flip(
        stack.deploy(lab([ns1, ns2], { www: "192.0.2.11" })),
      );
      expect(unpromoted).toBeInstanceOf(Technitium.PrimaryUnreachable);
      yield* hasRoles([ns2], ["Secondary"]);

      // Promoted on request, the old secondary takes changes while the old primary stays down.
      const promoted = yield* stack.deploy(lab([ns1, ns2], { promote: "ns2", www: "192.0.2.11" }));
      expect(promoted.primary).toBe("ns2");
      yield* hasRoles([ns2], ["Primary"]);
      yield* answers(ns2, "www.app.test.invalid", ["192.0.2.11"]);

      // The old primary comes back with its old configuration, and promote is cleared: it joins the new primary as a
      // secondary.
      const returned = yield* nodes.restart(ns1);
      yield* hasRoles([returned], ["Primary"]);
      const rejoined = yield* stack.deploy(lab([returned, ns2], { www: "192.0.2.11" }));
      expect(rejoined.primary).toBe("ns2");
      yield* hasRoles([returned, ns2], ["Secondary", "Primary"]);
      yield* answers(returned, "www.app.test.invalid", ["192.0.2.11"]);

      // Rebuilt from nothing, it joins as a secondary with no other step.
      // Technitium loses later NOTIFYs to a node replaced while one is in flight: docs/research/2026-12-06-technitium-lost-notify.md
      yield* Effect.sleep("10 seconds");
      yield* nodes.remove(returned);
      const rebuilt = yield* nodes.start("ns1");
      yield* hasRoles([rebuilt], ["none"]);
      yield* stack.deploy(lab([rebuilt, ns2], { www: "192.0.2.12" }));
      yield* hasRoles([rebuilt, ns2], ["Secondary", "Primary"]);
      for (const node of [rebuilt, ns2]) {
        yield* answers(node, "www.app.test.invalid", ["192.0.2.12"]);
        yield* answers(node, `router.${domain}`, ["192.0.2.1"]);
      }
      const settled = yield* stack.plan(lab([rebuilt, ns2], { www: "192.0.2.12" }));
      expect(Arr.dedupe(Record.values(actions(settled)))).toEqual(["noop"]);

      // Removed: no cluster, no zones, no forwarders, no blocklists, nothing allowed.
      yield* stack.destroy();
      yield* hasRoles([rebuilt, ns2], ["none", "none"]);
      for (const node of [rebuilt, ns2]) {
        const zones = yield* read(ZoneList, node, "zones/list");
        expect(Arr.map(zones.zones, (zone) => zone.name)).toEqual([]);
      }
      const settings = yield* read(Settings, ns2, "settings/get");
      expect(settings).toEqual({ forwarders: null, blockListUrls: null });
      const stillAllowed = yield* allows(ns2);
      expect(stillAllowed).toBe(false);
    }),
  { timeout: 900_000 },
);
