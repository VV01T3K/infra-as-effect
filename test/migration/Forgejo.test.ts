/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// The switch-over's Forgejo steps (migration/; deleted with it): its secrets copied to the new names, and its backup
// converted to the new Forgejo's.
import { expect } from "bun:test";
import * as Docker from "@alchemy.run/docker";
import * as Test from "@alchemy.run/test/Bun";
import { adopt } from "alchemy/AdoptPolicy";
import { RemovalPolicy } from "alchemy/RemovalPolicy";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { convertForgejoDump } from "../../migration/ForgejoDump.ts";
import { copySecrets } from "../../migration/Secrets.ts";
import * as Data from "../../src/Backups/Data.ts";
import * as Git from "../../src/Git/index.ts";
import * as Process from "../../src/lib/Process.ts";
import * as DockerSsh from "../../src/providers/Docker/index.ts";
import * as Forgejo from "../../src/providers/Forgejo/index.ts";
import * as Host from "../../src/providers/Host/index.ts";
import * as OpenBao from "../../src/providers/OpenBao/index.ts";
import * as Dev from "../fixtures/DevGuests.ts";
import { docker, eventually } from "../fixtures/Docker.ts";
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

type Fixture = Effect.Success<typeof fixture>;

/** Forgejo on the guest, its secrets in the test OpenBao's `secret/services/forgejo`. */
const forgejo = (f: Fixture) =>
  Effect.gen(function* () {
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
      // Its data and secrets are protected otherwise.
    }).pipe(Effect.provideService(RemovalPolicy, "destroy"));
  });

/** A value in curl's configuration (stdin), quoted: its backslashes and quotes escaped. */
const quoted = (value: string) =>
  `"${Str.replaceAll('"', '\\"')(Str.replaceAll("\\", "\\\\")(value))}"`;

/** Forgejo's API at `path`, as the administrator with `password`, trusting only the test's CA. */
const api = (f: Fixture, password: string, method: string, path: string, body?: unknown) =>
  Effect.gen(function* () {
    const json =
      body === undefined
        ? undefined
        : yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(body);
    const data =
      json === undefined
        ? []
        : ['header = "Content-Type: application/json"', `data = ${quoted(json)}`];
    return yield* Process.run(
      "curl",
      [
        "--silent",
        "--show-error",
        "--fail",
        "--max-time",
        "30",
        "--cacert",
        f.caFile,
        "--config",
        "-",
        `https://${f.guest.address}:3000/api/v1/${path}`,
      ],
      {
        stdin: Arr.join(
          [
            `user = ${quoted(`${admin.username}:${password}`)}`,
            `request = "${method}"`,
            ...data,
            "",
          ],
          "\n",
        ),
      },
    );
  });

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

      // The other services' old secrets, made up.
      const others = {
        alerts: { discord_webhook_url: "https://discord.example/api/webhooks/1/a" },
        samba: { samba_wojtek_password: "a-samba-password" },
        pdm: { pdm_root_password: "a-pdm-password" },
        traefik: {
          cloudflare_api_token: "a-dns-token",
          cloudflared_token: Base64.encode('{"a":"an-account","t":"a-tunnel","s":"c2VjcmV0"}'),
        },
      };
      for (const [name, data] of Record.toEntries<string, Readonly<Record<string, string>>>(
        others,
      )) {
        yield* f.client.write(`secret/data/services/${name}`, "writing the old secrets", { data });
      }

      yield* copySecrets("secret").pipe(Effect.provideService(OpenBao.OpenBaoClient, f.client));
      // Once more changes nothing: the new names already hold the same values.
      const again = yield* copySecrets("secret").pipe(
        Effect.provideService(OpenBao.OpenBaoClient, f.client),
      );
      expect(again).toEqual([]);

      const at = (name: string) =>
        f.client
          .read(
            `secret/data/services/${name}`,
            "reading a secret",
            Schema.Struct({ data: Schema.Record(Schema.String, Schema.String) }),
          )
          .pipe(Effect.map((stored) => stored?.data));
      const alerts = yield* at("alerts");
      expect(alerts?.["discordWebhook"]).toBe(others.alerts.discord_webhook_url);
      const samba = yield* at("samba");
      expect(samba?.["wojtekPassword"]).toBe(others.samba.samba_wojtek_password);
      const cloudflare = yield* at("cloudflare");
      expect(cloudflare).toEqual({ dnsToken: "a-dns-token", accountId: "an-account" });
      // The hash is the old password's: hashed with the same salt, it comes out the same.
      const pdm = yield* at("pdm");
      const hash = pdm?.["rootPasswordHash"] ?? "";
      const [, , salt = ""] = Str.split(hash, "$");
      const same = yield* Process.run("openssl", ["passwd", "-6", "-salt", salt, "-stdin"], {
        stdin: others.pdm.pdm_root_password,
      });
      expect(hash).toBe(Str.trim(same));

      yield* stack.deploy(forgejo(f).pipe(adopt(true)));

      // The old password logs in, and the old secret key is the one Forgejo reads.
      const version = yield* api(f, old.forgejo_admin_password, "GET", "version");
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

test.provider(
  "infra-as-script's Forgejo dump, converted, is what the new Forgejo's restore brings back",
  (stack) =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* stack.destroy();
      yield* stack.deploy(forgejo(f));
      const secrets = yield* f.client.read(
        "secret/data/services/forgejo",
        "reading the secrets",
        Schema.Struct({ data: Schema.Struct({ adminPassword: Schema.String }) }),
      );
      const password = yield* Effect.fromNullishOr(secrets?.data.adminPassword);
      yield* api(f, password, "POST", "user/repos", { name: "kept", auto_init: true });

      // infra-as-script's dump (its inventory/hosts.yml, backups.forgejo; its app.ini is in the image's default place, this
      // Forgejo's in /etc/forgejo), then the repository goes: the restore
      // brings it back.
      yield* Dev.inGuest(
        f.guest,
        `set -e; d=/var/tmp/old-forgejo; rm -rf "$d"; mkdir -p -m 700 "$d"
docker exec forgejo forgejo --config /etc/forgejo/app.ini dump --type tar --skip-log --skip-package-data --skip-index --skip-repo-archives -f - > "$d/forgejo.tar"`,
      );
      const work = yield* fs.makeTempDirectoryScoped({ prefix: "iae-migration-forgejo-" });
      const old = path.join(work, "old.tar");
      yield* docker(["cp", `${f.guest.name}:/var/tmp/old-forgejo/forgejo.tar`, old]);
      yield* Dev.inGuest(f.guest, "rm -rf /var/tmp/old-forgejo");
      yield* api(f, password, "DELETE", `repos/${admin.username}/kept`);

      yield* convertForgejoDump({ dump: old, into: path.join(work, "converted") });
      yield* docker([
        "cp",
        path.join(work, "converted", "forgejo.tar"),
        `${f.guest.name}:/var/tmp/forgejo.tar`,
      ]);
      // As the new restore unpacks a backup (test/Lab/Build.lab.test.ts, restoreVolume): Forgejo stopped, its volume
      // emptied, the tar unpacked into it.
      yield* Dev.inGuest(
        f.guest,
        `set -e
source=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "${Git.dataPath}"}}{{.Source}}{{end}}{{end}}' forgejo)
[ -n "$source" ]
docker stop forgejo >/dev/null
find "$source" -mindepth 1 -delete
tar -C "$source" -xpf /var/tmp/forgejo.tar
rm -f /var/tmp/forgejo.tar
docker start forgejo >/dev/null`,
      );
      const readme = yield* eventually(
        api(f, password, "GET", `repos/${admin.username}/kept/contents/README.md`),
        { every: "1 second", within: "90 seconds" },
      );
      expect(readme).toContain('"name":"README.md"');
      yield* stack.destroy();
    }).pipe(Effect.scoped),
  { timeout: 600_000 },
);
