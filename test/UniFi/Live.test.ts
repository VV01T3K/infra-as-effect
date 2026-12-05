/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// The UniFi resources live, through the router's APIs: the same scenarios as Local.test.ts, against an HTTPS stub of
// the APIs on 127.0.0.1 in front of the in-memory router (Stub.ts). There is no real router here. Also the pin: the
// live client trusts only the certificate it is given, and sends nothing to a server with another key.
import { expect } from "bun:test";
import * as Test from "@alchemy.run/test/Bun";
import * as Plan from "alchemy/Plan";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Str from "effect/String";
import * as UniFi from "../../src/UniFi/index.ts";
import { LiveRouter } from "../../src/UniFi/Live.ts";
import { Router } from "../../src/UniFi/Router.ts";
import { scenarios } from "./scenarios.ts";
import * as Stub from "./Stub.ts";

const router = UniFi.Fake.make();
const connection = Deferred.makeUnsafe<UniFi.RouterConnection["Service"]>();

const { test, beforeAll } = Test.make({
  providers: UniFi.providers.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.effect(UniFi.RouterConnection, Deferred.await(connection)),
        // The live providers reach the in-memory router only through the stub; this one is never used.
        Layer.succeed(UniFi.LocalRouterOptions, { router: UniFi.Fake.make() }),
      ),
    ),
  ),
});

const connectionTo = (stub: Stub.Stub, certificate: string): UniFi.RouterConnection["Service"] => ({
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
  service: UniFi.RouterConnection["Service"],
  use: (live: Router["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(
      LiveRouter.pipe(Layer.provide(Layer.succeed(UniFi.RouterConnection, service))),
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
      const refused = yield* Effect.flip(
        withRouter(connectionTo(impostor, certificate.certificate), (live) => live.networks.list),
      );
      expect(refused).toBeInstanceOf(UniFi.RouterCertificateRefused);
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
