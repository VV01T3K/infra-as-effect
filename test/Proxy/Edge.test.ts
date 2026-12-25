/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// The edge against a fake of Cloudflare's API on 127.0.0.1 (test/providers/Cloudflare/Fake.ts): nothing reaches
// Cloudflare.
import { expect } from "bun:test";
import * as Drift from "alchemy/Drift";
import * as Plan from "alchemy/Plan";
import * as Arr from "effect/Array";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Inventory from "../../src/Inventory.ts";
import * as Cloudflare from "../../src/providers/Cloudflare/index.ts";
import * as Proxy from "../../src/Proxy/index.ts";
import * as Test from "../fixtures/Harness.ts";
import { actions } from "../fixtures/Plan.ts";
import * as Fake from "../providers/Cloudflare/Fake.ts";

const connection = Deferred.makeUnsafe<Cloudflare.Connection>();

const { test, beforeAll } = Test.make({
  providers: Cloudflare.providers().pipe(
    Layer.provide(connection.pipe(Deferred.await, Layer.succeed(Cloudflare.Credentials))),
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

/** What the WAF rule blocks. */
const adminPaths =
  '(http.host eq "cruise.example.test" and starts_with(http.request.uri.path, "/admin"))';

const edge = (labRoutes: Routes, origin = "10.99.0.2") =>
  Proxy.Edge("edge", {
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
        expression: adminPaths,
        action: "block",
      },
    ],
    access: [{ route: "blog", include: [{ email: "owner@example.test" }] }],
  });

const recordsNamed = (fake: Fake.FakeCloudflare, name: string) =>
  Arr.filter([...fake.records.values()], (record) => record["name"] === name);

/** What `alchemy drift` found in the scratch stack, or with `repair` what `--repair` did, by logical id. */
const drift = (stack: Test.ScratchStack, repair = false) =>
  (repair ? Drift.repair(stack) : Drift.detect(stack)).pipe(
    Effect.map((result) =>
      Record.fromEntries(
        Arr.map(Record.values(result.resources), (row) => [row.logicalId, row.action] as const),
      ),
    ),
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- drift reads the scratch's state, which the test body isn't given.
    Effect.provide(stack.state),
  );

/** A change in the dashboard: a PUT to the API that goes past Alchemy. */
const byHand = (fake: Fake.FakeCloudflare, path: string, body: unknown) =>
  HttpClientRequest.put(`${fake.apiBaseUrl}${path}`).pipe(
    HttpClientRequest.bodyJson(body),
    Effect.flatMap(HttpClient.execute),
    Effect.map((response) => expect(response.status).toBe(200)),
  );

test.provider(
  "routes the public routes through the tunnel, plans nothing the second time, adds a route in place, and removes it all",
  (stack) =>
    Effect.gen(function* () {
      const fake = yield* fixture;
      yield* stack.destroy();
      // As Cloudflare does, the fake keeps a zone's ruleset once it had one, and a later deploy adopts it.
      fake.rulesets.clear();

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
          rules: [
            {
              description: "block the admin paths",
              expression: adminPaths,
              action: "block",
              enabled: true,
            },
          ],
        },
      ]);
      expect([...fake.applications.values()]).toMatchObject([
        {
          type: "self_hosted",
          domain: "blog.example.test",
          policies: [{ decision: "allow", include: [{ email: { email: "owner@example.test" } }] }],
        },
      ]);
      expect(tunnel.token.pipe(Redacted.value)).toBe(
        Fake.tunnelToken({ accountId: fake.accountId, tunnelId: tunnel.tunnelId }),
      );

      // Nothing changed: nothing to do.
      const again = yield* stack.plan(edge(routes));
      expect(Arr.dedupe(Record.values(actions(again)))).toEqual(["noop"]);

      // A new public route: the tunnel's ingress changes in place, the tunnel stays (same id, same token), and the
      // route gets a record.
      const more: Routes = { ...routes, docs: { backend: "web", exposure: "public" } };
      const planned = yield* stack.plan(edge(more));
      expect(actions(planned)).toMatchObject({
        "edge/tunnel": "noop",
        "edge/ingress": "update",
        "edge/route-docs": "create",
        "edge/route-blog": "noop",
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
);

test.provider(
  "refuses an origin a search domain could change, and Access for a route that isn't public, before anything is made",
  (stack) =>
    Effect.gen(function* () {
      const fake = yield* fixture;
      const before = fake.requests.length;
      const short: unknown = yield* Effect.flip(stack.plan(edge(routes, "traefik")));
      expect(short).toBeInstanceOf(Proxy.InvalidEdge);
      expect(String(short)).toContain('origin "traefik" is neither');
      const lan: unknown = yield* Effect.flip(
        stack.plan(
          Proxy.Edge("edge", {
            inventory: inventory(routes),
            zone: "example.test",
            tunnel: tunnelName,
            origin: "traefik.lab.example.test.",
            access: [{ route: "admin", include: [{ email: "owner@example.test" }] }],
          }),
        ),
      );
      expect(lan).toBeInstanceOf(Proxy.InvalidEdge);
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
);

test.provider(
  "a WAF rule and a tunnel route added in the dashboard: the plan sees neither, drift shows both, and repair removes them",
  (stack) =>
    Effect.gen(function* () {
      const fake = yield* fixture;
      yield* stack.destroy();
      const { tunnel } = yield* stack.deploy(edge(routes));
      const zoneId = fake.zones.get("example.test")?.id;
      const deployedRules = fake.rulesets.get(`${zoneId}/http_request_firewall_custom`)?.["rules"];
      const deployedIngress = fake.configurations.get(tunnel.tunnelId)?.["config"];
      expect(deployedRules).toMatchObject([
        { description: "block the admin paths", action: "block" },
      ]);
      const inSync = {
        tunnel: "unchanged",
        ingress: "unchanged",
        "route-blog": "unchanged",
        "route-cruise": "unchanged",
        "record-TXT-lab.example.test": "unchanged",
        firewall: "unchanged",
        "access-blog": "unchanged",
      } as const;
      const before = yield* drift(stack);
      expect(before).toEqual(inSync);

      yield* byHand(
        fake,
        `/zones/${zoneId}/rulesets/phases/http_request_firewall_custom/entrypoint`,
        {
          name: "infra-as-effect custom rules",
          rules: [
            ...Arr.filter(Arr.isArray(deployedRules) ? deployedRules : [], Predicate.isObject),
            { description: "added by hand", expression: "true", action: "log", enabled: true },
          ],
        },
      );
      yield* byHand(
        fake,
        `/accounts/${fake.accountId}/cfd_tunnel/${tunnel.tunnelId}/configurations`,
        {
          config: {
            ingress: [
              { hostname: "extra.example.test", service: "http://10.99.0.9" },
              { service: "http_status:404" },
            ],
          },
        },
      );

      const plan = yield* stack.plan(edge(routes));
      expect(Arr.dedupe(Record.values(actions(plan)))).toEqual(["noop"]);
      const found = yield* drift(stack);
      expect(found).toEqual({ ...inSync, ingress: "drifted", firewall: "drifted" });

      const repaired = yield* drift(stack, true);
      expect(repaired).toEqual({
        ...inSync,
        ingress: "repaired",
        firewall: "repaired",
      });
      expect(fake.rulesets.get(`${zoneId}/http_request_firewall_custom`)?.["rules"]).toMatchObject([
        { description: "block the admin paths", action: "block" },
      ]);
      expect(fake.configurations.get(tunnel.tunnelId)?.["config"]).toEqual(deployedIngress);
      const after = yield* drift(stack);
      expect(after).toEqual(inSync);

      yield* stack.destroy();
      expect(fake.unhandled).toEqual([]);
    }),
);
