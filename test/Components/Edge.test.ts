/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// The edge at Cloudflare, against a fake of Cloudflare's API on 127.0.0.1 (test/Cloudflare/Fake.ts): nothing reaches
// Cloudflare. The tunnel's routes and the records come from the inventory's public routes, a second plan has nothing
// to do, a new route changes the tunnel in place, and removing the edge removes what it made.
import { expect } from "bun:test";
import * as Test from "@alchemy.run/test/Bun";
import * as Plan from "alchemy/Plan";
import * as Arr from "effect/Array";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Cloudflare from "../../src/Cloudflare/index.ts";
import * as Components from "../../src/Components/index.ts";
import * as Inventory from "../../src/Inventory.ts";
import * as Fake from "../Cloudflare/Fake.ts";

const connection = Deferred.makeUnsafe<Cloudflare.CloudflareConnection["Service"]>();

const { test, beforeAll } = Test.make({
  providers: Cloudflare.providers.pipe(
    Layer.provide(Layer.effect(Cloudflare.CloudflareConnection, Deferred.await(connection))),
  ),
});

const fixture = beforeAll(
  Effect.gen(function* () {
    const fake = yield* Fake.serve(["example.test"]);
    yield* Deferred.succeed(connection, {
      accountId: fake.accountId,
      apiToken: Redacted.make("fake-token"),
      apiBaseUrl: fake.apiBaseUrl,
    });
    return fake;
  }),
);

type Routes = Readonly<Record<string, Inventory.Route<"web">>>;
const inventory = (routes: Routes) =>
  Inventory.make({
    domains: { public: "example.test", lan: "lab.example.test" },
    hosts: { apps: { address: "10.99.0.20" } },
    backends: { web: { host: "apps", port: 8080 } },
    routes,
  });

const routes: Routes = {
  cruise: { backend: "web", exposure: "public" },
  blog: { backend: "web", exposure: "public" },
  admin: { backend: "web", exposure: "lan" },
};

// Unique per run: other runs may share a fake's names in logs, never its state.
const tunnelName = `iae-test-${SecureRandom.uuidV4Unsafe()}`;

const edge = (labRoutes: Routes, origin = "10.99.0.2") =>
  Components.Edge("edge", {
    inventory: inventory(labRoutes),
    zone: "example.test",
    tunnel: tunnelName,
    origin,
    records: [
      { name: "lab.example.test", type: "TXT", content: "lab names are answered by the lab" },
    ],
    firewall: [
      {
        description: "block the admin paths",
        expression:
          '(http.host eq "cruise.example.test" and starts_with(http.request.uri.path, "/admin"))',
        action: "block",
      },
    ],
    access: [{ route: "blog", include: [{ email: "owner@example.test" }] }],
  });

const actions = (plan: Plan.Plan) =>
  Record.fromEntries(
    Arr.map(Plan.describePlan(plan).resources, (row) => [row.logicalId, row.action] as const),
  );

const recordsNamed = (fake: Fake.FakeCloudflare, name: string) =>
  Arr.filter([...fake.records.values()], (record) => record["name"] === name);

test.provider(
  "routes the public routes through the tunnel, plans nothing the second time, adds a route in place, and removes it all",
  (stack) =>
    Effect.gen(function* () {
      const fake = yield* fixture;
      yield* stack.destroy();

      const first = yield* stack.plan(edge(routes));
      expect(Arr.dedupe(Record.values(actions(first)))).toEqual(["create"]);
      const { tunnel } = yield* stack.deploy(edge(routes));

      // The tunnel's configuration: each public route to the origin with its own name, then 404. No LAN route.
      const config = fake.configurations.get(tunnel.tunnelId)?.["config"];
      expect(config).toEqual({
        ingress: [
          {
            hostname: "blog.example.test",
            service: "https://10.99.0.2",
            originRequest: {
              originServerName: "blog.example.test",
              httpHostHeader: "blog.example.test",
            },
          },
          {
            hostname: "cruise.example.test",
            service: "https://10.99.0.2",
            originRequest: {
              originServerName: "cruise.example.test",
              httpHostHeader: "cruise.example.test",
            },
          },
          { service: "http_status:404" },
        ],
      });
      // A proxied CNAME to the tunnel per public route, and the extra record.
      for (const name of ["blog.example.test", "cruise.example.test"]) {
        expect(recordsNamed(fake, name)).toMatchObject([
          { type: "CNAME", content: `${tunnel.tunnelId}.cfargotunnel.com`, proxied: true },
        ]);
      }
      expect(recordsNamed(fake, "admin.lab.example.test")).toEqual([]);
      expect(recordsNamed(fake, "lab.example.test")).toMatchObject([
        { type: "TXT", content: "lab names are answered by the lab" },
      ]);
      const rules = [...fake.rulesets.values()];
      expect(rules).toMatchObject([
        {
          phase: "http_request_firewall_custom",
          rules: [{ description: "block the admin paths", action: "block" }],
        },
      ]);
      expect([...fake.applications.values()]).toMatchObject([
        { type: "self_hosted", domain: "blog.example.test" },
      ]);
      expect(tunnel.token.pipe(Redacted.value)).toBe(`fake-token-${tunnel.tunnelId}`);

      // Nothing changed: nothing to do.
      const again = yield* stack.plan(edge(routes));
      expect(Arr.dedupe(Record.values(actions(again)))).toEqual(["noop"]);

      // A new public route: the tunnel changes in place (same id, same token) and gets a record.
      const more: Routes = { ...routes, docs: { backend: "web", exposure: "public" } };
      const planned = yield* stack.plan(edge(more));
      expect(actions(planned)).toMatchObject({
        tunnel: "update",
        "route-docs": "create",
        "route-blog": "noop",
      });
      const changed = yield* stack.deploy(edge(more));
      expect(changed.tunnel.tunnelId).toBe(tunnel.tunnelId);
      expect(recordsNamed(fake, "docs.example.test")).toHaveLength(1);

      // Removed: the tunnel is deleted, its records and the Access application are gone.
      yield* stack.destroy();
      expect(fake.tunnels.get(tunnel.tunnelId)?.["deleted_at"]).not.toBeNull();
      expect(recordsNamed(fake, "cruise.example.test")).toEqual([]);
      expect(recordsNamed(fake, "lab.example.test")).toEqual([]);
      expect([...fake.applications.values()]).toEqual([]);
      expect(
        Arr.flatMap([...fake.rulesets.values()], (ruleset) =>
          Arr.isArray(ruleset["rules"]) ? ruleset["rules"] : [],
        ),
      ).toEqual([]);
      expect(fake.unhandled).toEqual([]);
    }),
  { timeout: 60_000 },
);

test.provider(
  "refuses an origin a search domain could change, and Access for a route that isn't public, before anything is made",
  (stack) =>
    Effect.gen(function* () {
      const fake = yield* fixture;
      const before = fake.requests.length;
      const short: unknown = yield* Effect.flip(stack.plan(edge(routes, "traefik")));
      expect(short).toBeInstanceOf(Components.InvalidEdge);
      expect(String(short)).toContain('origin "traefik" is neither');
      const lan: unknown = yield* Effect.flip(
        stack.plan(
          Components.Edge("edge", {
            inventory: inventory(routes),
            zone: "example.test",
            tunnel: tunnelName,
            origin: "traefik.lab.example.test.",
            access: [{ route: "admin", include: [{ email: "owner@example.test" }] }],
          }),
        ),
      );
      expect(lan).toBeInstanceOf(Components.InvalidEdge);
      expect(String(lan)).toContain('"admin" is no public route');
      expect(fake.requests.length).toBe(before);

      // A name ending in a dot is an origin.
      const rooted = yield* stack.plan(edge(routes, "traefik.lab.example.test."));
      const tunnelPlanned = Arr.findFirst(
        Plan.describePlan(rooted).resources,
        (row) => row.logicalId === "tunnel",
      ).pipe(Option.isSome);
      expect(tunnelPlanned).toBe(true);
    }),
  { timeout: 60_000 },
);
