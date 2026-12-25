/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// OpenBao's TLS CA and the certificates from it, against a dev server (test/fixtures/OpenBaoServer.ts), with the deploy
// token only.
import { expect } from "bun:test";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- effect/crypto reads no X.509 certificates.
import { createPrivateKey, X509Certificate } from "node:crypto";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Process from "../../../src/lib/Process.ts";
import * as OpenBao from "../../../src/providers/OpenBao/index.ts";
import * as Test from "../../fixtures/Harness.ts";
import * as OpenBaoStage from "../../fixtures/OpenBaoServer.ts";
import { actions } from "../../fixtures/Plan.ts";

const connection = Deferred.makeUnsafe<OpenBao.Connection>();
const { test, beforeAll } = Test.make({
  providers: OpenBao.providers().pipe(
    Layer.provide(Layer.succeed(OpenBao.Credentials, connection.pipe(Deferred.await))),
  ),
});

const fixture = beforeAll(
  Effect.gen(function* () {
    const stage = yield* OpenBaoStage.make({ name: "certificates" });
    const login = { address: stage.address, token: stage.deployToken };
    yield* Deferred.succeed(connection, login);
    // Past the provider, with the deploy token: what a test sees and changes by hand.
    const http = yield* HttpClient.HttpClient;
    return yield* OpenBao.OpenBaoClient.make.pipe(
      Effect.provideService(OpenBao.Credentials, Effect.succeed(login)),
      Effect.provideService(HttpClient.HttpClient, http),
    );
  }),
);

const day = 24 * 60 * 60;

/** An engine at `path` with its CA and a role, and one certificate from it, with the CA's own certificate. */
const lab = (
  path: string,
  options?: {
    readonly names?: ReadonlyArray<string>;
    readonly addresses?: ReadonlyArray<string>;
    readonly engine?: number;
    readonly ttl?: number;
  },
) =>
  Effect.gen(function* () {
    const engine = yield* OpenBao.SecretsMount("engine", {
      path,
      type: "pki",
      maxTtl: options?.engine ?? 3650 * day,
    });
    const ca = yield* OpenBao.PkiCa("ca", {
      mount: engine.path,
      commonName: "Lab CA",
      ttl: 3650 * day,
    });
    const role = yield* OpenBao.PkiRole("role", {
      mount: ca.mount,
      name: "services",
      allowedNames: ["git.lab.example.test", "dns.lab.example.test"],
      maxTtl: 364 * day,
    });
    const tls = yield* OpenBao.Certificate("tls", {
      mount: role.mount,
      role: role.name,
      ca: ca.certificate,
      names: options?.names ?? ["git.lab.example.test"],
      addresses: options?.addresses ?? ["10.0.0.5"],
      ttl: options?.ttl ?? 364 * day,
    });
    return { ca: ca.certificate, tls };
  }).pipe(RemovalPolicy.destroy());

const noop = { engine: "noop", ca: "noop", role: "noop", tls: "noop" } as const;

const Keys = Schema.Struct({ keys: Schema.Array(Schema.String) });

test.provider(
  "a certificate for a service's name and address comes from the CA, with its key, and a second plan is empty",
  (stack) =>
    Effect.gen(function* () {
      const bao = yield* fixture;
      yield* stack.destroy();
      const { ca, tls } = yield* stack.deploy(lab("create-pki"));

      const root = new X509Certificate(ca);
      const certificate = new X509Certificate(tls.certificate);
      expect(root.ca).toBe(true);
      expect(root.subject).toBe("CN=Lab CA");
      expect(certificate.ca).toBe(false);
      expect(certificate.verify(root.publicKey)).toBe(true);
      expect(certificate.checkIssued(root)).toBe(true);
      expect(certificate.checkHost("git.lab.example.test")).toBe("git.lab.example.test");
      expect(certificate.checkIP("10.0.0.5")).toBe("10.0.0.5");
      const key = Redacted.value(tls.key);
      expect(certificate.checkPrivateKey(createPrivateKey(key))).toBe(true);
      // Longer than the engine's default limit of 32 days.
      const now = yield* Clock.currentTimeMillis;
      expect(tls.validUntil - now).toBeGreaterThan(363 * day * 1000);
      expect(root.validToDate.getTime() - now).toBeGreaterThan(3649 * day * 1000);

      // The PKCS#12 holds the same certificate and key.
      const unpacked = yield* Process.run(
        "sh",
        ["-c", "base64 -d | openssl pkcs12 -passin pass: -nodes"],
        { stdin: Redacted.value(tls.pfx) },
      );
      expect(new X509Certificate(unpacked).fingerprint256).toBe(certificate.fingerprint256);
      expect(certificate.checkPrivateKey(createPrivateKey(unpacked))).toBe(true);

      const again = yield* stack.plan(lab("create-pki"));
      expect(actions(again)).toEqual(noop);

      // For servers only, for none but the role's names, and no longer than it says.
      expect(certificate.keyUsage).toEqual(["1.3.6.1.5.5.7.3.1"]);
      const issue = (request: Readonly<Record<string, string>>) =>
        bao.write("create-pki/issue/services", "test", request);
      for (const name of [
        "bank.example.test",
        "*.lab.example.test",
        "*.git.lab.example.test",
        "x.git.lab.example.test",
        "localhost",
      ]) {
        const refused = yield* Effect.flip(issue({ common_name: name }));
        expect(refused.message).toContain("not allowed");
      }
      const long = yield* issue({
        common_name: "git.lab.example.test",
        ttl: `${3650 * day}s`,
      }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ certificate: Schema.String }))),
      );
      const { validFromDate, validToDate } = new X509Certificate(long.certificate);
      // The thirty seconds before now are OpenBao's own.
      expect(validToDate.getTime() - validFromDate.getTime()).toBe((364 * day + 30) * 1000);

      yield* stack.destroy();
      const engine = yield* bao.read("sys/mounts/create-pki", "test", Schema.Unknown);
      expect(engine).toBeUndefined();
    }),
);

test.provider(
  "it is issued anew for another address, for another CA, and near its end, and not before; its CA stays",
  (stack) =>
    Effect.gen(function* () {
      const bao = yield* fixture;
      yield* stack.destroy();
      const first = yield* stack.deploy(lab("renew-pki"));

      const moved = lab("renew-pki", { addresses: ["10.0.0.6"] });
      const changed = yield* stack.plan(moved);
      expect(actions(changed)).toEqual({ ...noop, tls: "update" });
      const second = yield* stack.deploy(moved);
      expect(second.ca).toBe(first.ca);
      expect(new X509Certificate(second.tls.certificate).checkIP("10.0.0.6")).toBe("10.0.0.6");
      expect(Redacted.value(second.tls.key)).not.toBe(Redacted.value(first.tls.key));

      // Asked to last three times as long as it does: less than a third is left.
      yield* stack.deploy(lab("renew-pki", { ttl: 100 * day }));
      const early = yield* stack.plan(lab("renew-pki", { ttl: 299 * day }));
      expect(actions(early)).toEqual(noop);
      const late = yield* stack.plan(lab("renew-pki", { ttl: 301 * day }));
      expect(actions(late)).toEqual({
        ...noop,
        tls: "update",
      });

      // The CA lost (an engine made anew): another one, and the certificate from it.
      const issuers = yield* bao.read("renew-pki/issuers?list=true", "test", Keys);
      yield* bao.remove(`renew-pki/issuer/${issuers?.keys[0]}`, "test");
      const third = yield* stack.deploy(lab("renew-pki"));
      expect(third.ca).not.toBe(first.ca);
      expect(
        new X509Certificate(third.tls.certificate).verify(new X509Certificate(third.ca).publicKey),
      ).toBe(true);
      const settled = yield* stack.plan(lab("renew-pki"));
      expect(actions(settled)).toEqual(noop);

      // The engine's own limit follows the props.
      const longer = lab("renew-pki", { engine: 7300 * day });
      const raised = yield* stack.plan(longer);
      expect(actions(raised)).toEqual({ ...noop, engine: "update" });
      yield* stack.deploy(longer);
      const last = yield* stack.plan(longer);
      expect(actions(last)).toEqual(noop);
      yield* stack.destroy();
    }),
);
