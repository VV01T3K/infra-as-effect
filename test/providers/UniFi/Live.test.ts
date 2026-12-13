/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// The UniFi resources live: the scenarios of Local.test.ts through an HTTPS stub of the router's APIs (Stub.ts), and
// the certificate pin.
import { expect } from "bun:test";
import * as Test from "@alchemy.run/test/Bun";
import * as Plan from "alchemy/Plan";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Str from "effect/String";
import * as UniFi from "../../../src/providers/UniFi/index.ts";
import { LiveRouter } from "../../../src/providers/UniFi/Live.ts";
import { Router } from "../../../src/providers/UniFi/Router.ts";
import * as Refusing from "./Refusing.ts";
import { scenarios } from "./scenarios.ts";
import * as Stub from "./Stub.ts";

const router = Refusing.make();
const connection = Deferred.makeUnsafe<UniFi.Connection>();

const { test, beforeAll } = Test.make({
  providers: UniFi.providers().pipe(
    Layer.provide(
      Layer.mergeAll(
        connection.pipe(Deferred.await, Layer.succeed(UniFi.Credentials)),
        // The live providers reach the in-memory router only through the stub; this one is never used.
        Layer.succeed(UniFi.LocalRouterOptions, { router: UniFi.Fake.make() }),
      ),
    ),
  ),
});

const connectionTo = (stub: Stub.Stub, certificate: string): UniFi.Connection => ({
  url: stub.url,
  certificate,
  apiKey: Redacted.make(stub.apiKey),
  login: { username: stub.username, password: Redacted.make(stub.password) },
});

const fixture = beforeAll(
  Effect.gen(function* () {
    const certificate = yield* Stub.makeCertificate();
    const stub = yield* Stub.serve(router, certificate);
    yield* Deferred.succeed(connection, connectionTo(stub, certificate.certificate));
    return { stub, certificate };
  }),
);

scenarios({ test, fake: fixture.pipe(Effect.as(router)), timeout: 60_000 });

/** Every planned action, by logical id. */
const actions = (plan: Plan.Plan) =>
  Record.fromEntries(
    Arr.map(Plan.describePlan(plan).resources, (row) => [row.logicalId, row.action] as const),
  );

/** The live router over `connection`, for one call. */
const withRouter = <A, E>(
  service: UniFi.Connection,
  use: (live: Router["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(
      LiveRouter.pipe(Layer.provide(Layer.succeed(UniFi.Credentials, Effect.succeed(service)))),
    );
    return yield* use(Context.get(context, Router));
  }).pipe(Effect.scoped);

test(
  "trusts only the pinned certificate: the right key is accepted, a server with another key gets no request",
  Effect.gen(function* () {
    const { stub, certificate } = yield* fixture;
    // The router's certificate: the stub answers.
    const networks = yield* withRouter(
      connectionTo(stub, certificate.certificate),
      (live) => live.networks.list,
    );
    expect(networks.length).toBeGreaterThan(0);

    // Another server at another address, with a certificate for the same name and another key.
    const impostorCertificate = yield* Stub.makeCertificate();
    yield* Effect.gen(function* () {
      const impostor = yield* Stub.serve(UniFi.Fake.make(), impostorCertificate);
      const [took, refused] = yield* withRouter(
        connectionTo(impostor, certificate.certificate),
        (live) => live.networks.list,
      ).pipe(Effect.flip, Effect.timed);
      expect(refused).toBeInstanceOf(UniFi.RouterCertificateRefused);
      // Not retried: Alchemy's policy would back off for some 20 seconds first.
      expect(took.pipe(Duration.toSeconds)).toBeLessThan(5);
      const login = yield* Effect.flip(
        withRouter(connectionTo(impostor, certificate.certificate), (live) => live.clients.list),
      );
      expect(login).toBeInstanceOf(UniFi.RouterCertificateRefused);
      // Neither the API key nor the login reached it.
      expect(impostor.requests).toEqual([]);
    }).pipe(Effect.scoped);

    // Pinned to the impostor's certificate, the real router is refused the same way.
    const before = stub.requests.length;
    const other = yield* Effect.flip(
      withRouter(connectionTo(stub, impostorCertificate.certificate), (live) => live.networks.list),
    );
    expect(other).toBeInstanceOf(UniFi.RouterCertificateRefused);
    expect(stub.requests.length).toBe(before);

    // Without TLS the pin can't apply: refused before anything is sent, the login included.
    const plain = {
      ...connectionTo(stub, certificate.certificate),
      url: Str.replace(/^https:/, "http:")(stub.url),
    };
    const insecure = yield* Effect.flip(withRouter(plain, (live) => live.clients.list));
    expect(insecure).toBeInstanceOf(UniFi.RouterCertificateRefused);
    expect(String(insecure)).toContain("is not HTTPS");
    expect(stub.requests.length).toBe(before);
  }),
);

test(
  "retries a busy router as Alchemy's deploys do",
  Effect.gen(function* () {
    const { stub, certificate } = yield* fixture;
    stub.unavailable(1);
    const before = stub.requests.length;
    const networks = yield* withRouter(
      connectionTo(stub, certificate.certificate),
      (live) => live.networks.list,
    );
    expect(networks.length).toBeGreaterThan(0);
    // The site list was asked twice: answered 503, then asked again.
    expect(stub.requests.slice(before, before + 2)).toEqual([
      "GET /proxy/network/integration/v1/sites",
      "GET /proxy/network/integration/v1/sites",
    ]);
  }),
);

test(
  "never sends a create twice: a busy router fails it at once",
  Effect.gen(function* () {
    const { stub, certificate } = yield* fixture;
    const before = stub.requests.length;
    const refused = yield* withRouter(connectionTo(stub, certificate.certificate), (live) =>
      Effect.gen(function* () {
        // The site's id first, so the 503 lands on the create.
        yield* live.zones.list;
        stub.unavailable(1);
        return yield* live.zones.create({ name: "Busy", networkIds: [] }).pipe(Effect.flip);
      }),
    );
    expect(refused).toBeInstanceOf(UniFi.RouterRequestFailed);
    const sent = Arr.filter(stub.requests.slice(before), Str.startsWith("POST "));
    expect(sent).toHaveLength(1);
  }),
);

test.provider(
  "a policy switched off on the router is not the declared one: the plan sees it, the deploy switches it on",
  (stack) =>
    Effect.gen(function* () {
      const { stub } = yield* fixture;
      yield* stack.destroy();
      const declared = UniFi.FirewallPolicy("block", {
        name: "Block Hotspot to Internal",
        action: "block",
        source: { zone: "Hotspot" },
        destination: { zone: "Internal" },
      });
      const deployed = yield* stack.deploy(declared);
      const again = yield* stack.plan(declared);
      expect(Arr.dedupe(Record.values(actions(again)))).toEqual(["noop"]);

      stub.disabledPolicies.add(deployed.id);
      const switchedOff = yield* stack.plan(declared);
      expect(actions(switchedOff)).toEqual({ block: "update" });
      yield* stack.deploy(declared);
      expect(stub.disabledPolicies.has(deployed.id)).toBe(false);
      yield* stack.destroy();
    }),
);
