/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// The UniFi resources live: the scenarios of Local.test.ts through an HTTPS stub of the router's APIs (Stub.ts), and
// the certificate pin.
import { expect } from "bun:test";
import * as Tls from "node:tls";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Str from "effect/String";
import * as UniFi from "../../../src/providers/UniFi/index.ts";
import { LiveRouter } from "../../../src/providers/UniFi/Live.ts";
import { type PortSettings, Router } from "../../../src/providers/UniFi/Router.ts";
import * as Test from "../../fixtures/Harness.ts";
import { actions } from "../../fixtures/Plan.ts";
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

scenarios({ test, fake: fixture.pipe(Effect.as(router)) });

/** A TLS server with `certificate` that only counts: the connections made to it, and what came over them. */
const impostorWith = (certificate: Stub.Certificate) =>
  Effect.gen(function* () {
    const seen = { connections: 0, bytes: 0 };
    const server = yield* Effect.acquireRelease(
      Effect.callback<Tls.Server>((resume) => {
        const made = Tls.createServer({ cert: certificate.certificate, key: certificate.key });
        made.on("connection", () => {
          seen.connections += 1;
        });
        made.on("secureConnection", (socket) => {
          socket.on("data", (data) => {
            seen.bytes += data.length;
          });
        });
        made.listen(0, "127.0.0.1", () => {
          resume(Effect.succeed(made));
        });
      }),
      (running) =>
        Effect.callback<void>((resume) => {
          running.close(() => {
            resume(Effect.void);
          });
        }),
    );
    const address = server.address();
    const port = typeof address === "object" ? address?.port : undefined;
    return { url: `https://127.0.0.1:${port}`, seen };
  });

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
      const impostor = yield* impostorWith(impostorCertificate);
      const toImpostor = { ...connectionTo(stub, certificate.certificate), url: impostor.url };
      const refused = yield* Effect.flip(withRouter(toImpostor, (live) => live.networks.list));
      expect(refused).toBeInstanceOf(UniFi.RouterCertificateRefused);
      const login = yield* Effect.flip(withRouter(toImpostor, (live) => live.clients.list));
      expect(login).toBeInstanceOf(UniFi.RouterCertificateRefused);
      // One connection each, as a refusal isn't tried again; neither the API key nor the login came over one.
      expect(impostor.seen).toEqual({ connections: 2, bytes: 0 });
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

test(
  "a port write sends the device's whole list back, with what it has no field for, and returns once the device took it",
  Effect.gen(function* () {
    const { stub, certificate } = yield* fixture;
    const mac = "aa:bb:cc:00:02:00";
    const device = router.devices.add(mac, 4);
    const uplink: PortSettings = { name: "uplink", forward: "all" };
    const overrides = new Map<number, PortSettings>([
      [1, uplink],
      [2, { name: "cam" }],
    ]);
    expect(router.devices.setOverrides(mac, overrides).ok).toBe(true);
    // Settings the in-memory router has no field for, on the port written and on another.
    stub.portExtras.set(`${mac}/1`, { poe_mode: "off", stp_port_mode: true });
    stub.portExtras.set(`${mac}/2`, { poe_mode: "auto", speed: 1000 });
    // Port numbers as strings: still the same ports, merged, not added again.
    stub.textIndices.add(mac);
    stub.provisioning.add(mac);
    const before = stub.requests.length;

    const port = yield* withRouter(connectionTo(stub, certificate.certificate), (live) =>
      Effect.gen(function* () {
        const networks = yield* live.networks.list;
        const fallback = yield* Effect.fromNullishOr(
          Arr.findFirst(networks, (network) => network.name === "Default").pipe(
            Option.getOrUndefined,
          ),
        );
        return yield* live.ports.write(mac, 2, {
          name: "camera",
          nativeNetworkId: fallback.id,
          forward: "native",
          taggedVlanMgmt: "block_all",
          settingPreference: "auto",
        });
      }),
    );
    expect(port.settings).toMatchObject({ name: "camera", forward: "native" });
    const stored = router.devices.get(mac);
    expect(stored.ok ? stored.value.overrides.get(1) : undefined).toEqual(uplink);
    expect(stub.portExtras.get(`${mac}/1`)).toEqual({ poe_mode: "off", stp_port_mode: true });
    expect(stub.portExtras.get(`${mac}/2`)).toEqual({ poe_mode: "auto", speed: 1000 });

    // Read once to write, then until the device has taken it: it says "provisioning" once after the write.
    const sent = stub.requests.slice(before);
    const reads = Arr.filter(sent, (line) => Str.endsWith(`/stat/device/${mac}`)(line));
    expect(reads).toHaveLength(3);
    expect(sent).toContain(`PUT /proxy/network/api/s/default/rest/device/${device.id}`);
  }),
);

test(
  "port writes to one device at once all land: each reads the list the one before wrote",
  Effect.gen(function* () {
    const { stub, certificate } = yield* fixture;
    const mac = "aa:bb:cc:00:03:00";
    router.devices.add(mac, 3);
    yield* withRouter(connectionTo(stub, certificate.certificate), (live) =>
      Effect.gen(function* () {
        const networks = yield* live.networks.list;
        const fallback = yield* Effect.fromNullishOr(
          Arr.findFirst(networks, (network) => network.name === "Default").pipe(
            Option.getOrUndefined,
          ),
        );
        yield* Effect.forEach(
          [1, 2, 3],
          (index) =>
            live.ports.write(mac, index, {
              name: `port ${index}`,
              nativeNetworkId: fallback.id,
              forward: "all",
              taggedVlanMgmt: "auto",
              settingPreference: "auto",
            }),
          { concurrency: "unbounded" },
        );
      }),
    );
    const stored = router.devices.get(mac);
    const names = stored.ok
      ? Arr.map([...stored.value.overrides.values()], (settings) => settings.name ?? "")
      : [];
    expect(Arr.sort(names, Order.String)).toEqual(["port 1", "port 2", "port 3"]);
  }),
);

test(
  "a port write the device doesn't keep fails, instead of passing for done",
  Effect.gen(function* () {
    const { stub, certificate } = yield* fixture;
    const mac = "aa:bb:cc:00:04:00";
    router.devices.add(mac, 2);
    stub.forgetful.add(mac);
    const failed = yield* withRouter(connectionTo(stub, certificate.certificate), (live) =>
      Effect.gen(function* () {
        const networks = yield* live.networks.list;
        const fallback = yield* Effect.fromNullishOr(
          Arr.findFirst(networks, (network) => network.name === "Default").pipe(
            Option.getOrUndefined,
          ),
        );
        return yield* live.ports
          .write(mac, 1, {
            name: "lost",
            nativeNetworkId: fallback.id,
            forward: "all",
            taggedVlanMgmt: "auto",
            settingPreference: "auto",
          })
          .pipe(Effect.flip);
      }),
    );
    expect(failed).toBeInstanceOf(UniFi.RouterRequestFailed);
    expect(String(failed)).toContain("does not have the settings written");
  }),
);
