/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// The switch-over's Forgejo step (migration/ForgejoSecrets.ts; deleted with migration/): Forgejo's first deploy, adopting the secret
// infra-as-script left, runs with its values.
import { expect } from "bun:test";
import * as Docker from "@alchemy.run/docker";
import * as Test from "@alchemy.run/test/Bun";
import { adopt } from "alchemy/AdoptPolicy";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { copyForgejoSecrets } from "../../migration/ForgejoSecrets.ts";
import * as Data from "../../src/Backups/Data.ts";
import * as Git from "../../src/Git/index.ts";
import * as Process from "../../src/lib/Process.ts";
import * as DockerSsh from "../../src/providers/Docker/index.ts";
import * as Forgejo from "../../src/providers/Forgejo/index.ts";
import * as Host from "../../src/providers/Host/index.ts";
import * as OpenBao from "../../src/providers/OpenBao/index.ts";
import * as Dev from "../fixtures/DevGuests.ts";
import { docker } from "../fixtures/Docker.ts";
import * as OpenBaoStage from "../fixtures/OpenBaoServer.ts";
import * as Tls from "../fixtures/Tls.ts";

const admin = { username: "infra", email: "infra@example.test" };
const harness = Dev.harness();
const baoConnection = Deferred.makeUnsafe<OpenBao.Connection>();

const { test, beforeAll } = Test.make({
  providers: Layer.mergeAll(
    DockerSsh.providers(),
    Host.providers(),
    Forgejo.providers(),
    OpenBao.providers().pipe(
      Layer.provide(baoConnection.pipe(Deferred.await, Layer.succeed(OpenBao.Credentials))),
    ),
  ).pipe(Layer.provide(harness.layer), Layer.orDie),
});

/** 32 random bytes in base64url: what Forgejo takes as its JWT secret. */
const random = () => Base64Url.encode(crypto.getRandomValues(new Uint8Array(32)));

const fixture = beforeAll(
  Effect.gen(function* () {
    const bao = yield* OpenBaoStage.make({ name: "migration-forgejo" });
    const { stage, directory } = yield* harness.start({ name: "migration-forgejo", guests: 1 });
    const guest = yield* Effect.fromOption(Arr.get(stage.guests, 0));
    // OpenBao on the guest's network: Forgejo's deploy fetches nothing from it, but the stack's calls go there.
    yield* Effect.acquireRelease(docker(["network", "connect", stage.network, bao.name]), () =>
      docker(["network", "disconnect", stage.network, bao.name]).pipe(Effect.orDie),
    );
    yield* Deferred.succeed(baoConnection, { address: bao.address, token: bao.deployToken });
    const http = yield* HttpClient.HttpClient;
    const credentials = Effect.succeed({ address: bao.address, token: bao.deployToken });
    const client = yield* OpenBao.OpenBaoClient.make.pipe(
      Effect.provideService(OpenBao.Credentials, credentials),
      Effect.provideService(HttpClient.HttpClient, http),
    );
    yield* Tls.makeCa(directory);
    const cert = yield* Tls.certificate({
      directory,
      name: guest.address,
      addresses: [guest.address],
      dns: false,
      file: "tls",
    });
    const tls: Git.ForgejoTls = {
      certificate: cert.certificate,
      key: cert.key,
      ca: yield* Effect.promise(() => Bun.file(`${directory}/ca.pem`).text()),
    };
    return { guest, directory, tls, client, caFile: `${directory}/ca.pem` };
  }),
  { timeout: 300_000 },
);

test.provider(
  "after the copy, Forgejo's first deploy takes over infra-as-script's secret and runs with its values",
  (stack) =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* stack.destroy();
      const old = {
        forgejo_secret_key: `secret-key-${random()}`,
        forgejo_internal_token: `internal-token-${random()}`,
        forgejo_jwt_secret: random(),
        forgejo_admin_password: `password-${random()}`,
        forgejo_runner_secret: `runner-${random()}`,
      };
      yield* f.client.write("secret/data/services/forgejo", "writing the old secrets", {
        data: old,
      });

      yield* copyForgejoSecrets({ mount: "secret", path: "services/forgejo" }).pipe(
        Effect.provideService(OpenBao.OpenBaoClient, f.client),
      );
      // Once more changes nothing: the new names already hold the same values.
      yield* copyForgejoSecrets({ mount: "secret", path: "services/forgejo" }).pipe(
        Effect.provideService(OpenBao.OpenBaoClient, f.client),
      );

      const forgejo = Effect.gen(function* () {
        const context = yield* Docker.Context("engine", {
          docker: `host=ssh://root@${f.guest.address}`,
        });
        return yield* Git.Forgejo("forgejo", {
          target: { host: f.guest.address, context },
          url: `https://${f.guest.address}:3000/`,
          tls: f.tls,
          secrets: { mount: "secret", path: "services/forgejo" },
          admin,
          backup: Data.exempt("a test's Forgejo, removed with the test"),
        });
      });
      yield* stack.deploy(forgejo.pipe(adopt(true)));

      // The old password logs in, and the old secret key is the one Forgejo reads.
      const version = yield* Process.run(
        "curl",
        [
          "--silent",
          "--show-error",
          "--fail",
          "--max-time",
          "10",
          "--cacert",
          f.caFile,
          "--config",
          "-",
          `https://${f.guest.address}:3000/api/v1/version`,
        ],
        { stdin: `user = "${admin.username}:${old.forgejo_admin_password}"\n` },
      );
      expect(version).toContain("version");
      const secretKey = yield* Dev.inGuest(f.guest, "cat /opt/forgejo-secrets/secret_key");
      expect(secretKey).toBe(old.forgejo_secret_key);
      // OpenBao holds the old keys still, and the same values under the new names.
      const stored = yield* f.client.read(
        "secret/data/services/forgejo",
        "reading the secrets",
        Schema.Struct({ data: Schema.Record(Schema.String, Schema.String) }),
      );
      expect(Option.fromNullishOr(stored?.data).pipe(Option.getOrThrow)).toEqual({
        ...old,
        secretKey: old.forgejo_secret_key,
        internalToken: old.forgejo_internal_token,
        jwtSecret: old.forgejo_jwt_secret,
        adminPassword: old.forgejo_admin_password,
      });
      yield* stack.destroy();
    }),
  { timeout: 600_000 },
);
