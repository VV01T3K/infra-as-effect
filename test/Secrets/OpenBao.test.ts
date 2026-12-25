/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// OpenBao on a dev guest: it comes up alone, is initialised from its guest, opens itself after a restart, and a
// snapshot its backup's dump took brings its data back into a new one after the old is lost.
import { expect } from "bun:test";
import * as Docker from "@alchemy.run/docker";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Data from "../../src/Backups/Data.ts";
import * as Process from "../../src/lib/Process.ts";
import { SshClient } from "../../src/lib/Ssh/SshClient.ts";
import * as DockerSsh from "../../src/providers/Docker/index.ts";
import * as Host from "../../src/providers/Host/index.ts";
import * as OpenBao from "../../src/providers/OpenBao/index.ts";
import { deployPolicy } from "../../src/providers/OpenBao/Providers.ts";
import * as Secrets from "../../src/Secrets/index.ts";
import type { Target } from "../../src/Target.ts";
import * as Dev from "../fixtures/DevGuests.ts";
import { eventually } from "../fixtures/Docker.ts";
import * as Test from "../fixtures/Harness.ts";
import { leaks } from "../fixtures/Secrets.ts";
import * as FixtureStack from "../fixtures/Stack.ts";

const port = 8200;
const harness = Dev.harness();
/** The token the OpenBao providers use: one with the deploy policy, made after `initialize`. */
const connection = Ref.makeUnsafe<OpenBao.Connection | undefined>(undefined);

const { test, beforeAll } = Test.make({
  providers: Layer.mergeAll(DockerSsh.providers(), Host.providers()).pipe(
    Layer.provide(harness.layer),
    Layer.orDie,
  ),
});

/** What the server holds, in a stack of its own: it is set up after the server comes up, as in the lab. */
const contentProviders = Layer.mergeAll(
  Host.providers(),
  OpenBao.providers().pipe(
    Layer.provide(
      // Set once OpenBao is initialised; nothing calls it before.
      connection.pipe(
        Ref.get,
        Effect.flatMap(Effect.fromNullishOr),
        Effect.orDie,
        Layer.succeed(OpenBao.Credentials),
      ),
    ),
  ),
).pipe(Layer.provide(harness.ssh), Layer.orDie);

const leftovers = (guest: Dev.Guest) =>
  Effect.all(
    {
      containers: Dev.inGuest(guest, "docker ps -a --format '{{.Names}}'"),
      networks: Dev.inGuest(guest, "docker network ls --filter type=custom --format '{{.Name}}'"),
      volumes: Dev.inGuest(guest, "docker volume ls -q"),
      files: Dev.inGuest(guest, "ls -A /opt /var/tmp"),
    },
    { concurrency: 1 },
  );

const fixture = beforeAll(
  Effect.gen(function* () {
    const { stage, options } = yield* harness.start({ name: "secrets-openbao", guests: 1 });
    const guest = yield* Effect.fromOption(Arr.get(stage.guests, 0));
    const client = yield* SshClient.make(options);
    const content = yield* FixtureStack.make("secrets-openbao-content", contentProviders);
    const http = yield* HttpClient.HttpClient;
    return { guest, client, content, http };
  }),
);

type Fixture = Effect.Success<typeof fixture>;

const target = (guest: Dev.Guest) =>
  Docker.Context("engine", { docker: `host=ssh://root@${guest.address}` }).pipe(
    Effect.map((context): Target => ({ host: guest.address, context })),
  );

const sealKey = Redacted.make(
  Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64"),
);

const server = (f: Fixture) =>
  Effect.gen(function* () {
    return yield* Secrets.OpenBaoServer("openbao", {
      target: yield* target(f.guest),
      sealKey,
      apiAddress: `http://${f.guest.address}:${port}`,
      backup: Data.exempt("a test's OpenBao: the test takes the dump itself"),
      publish: port,
    });
    // The test's data goes with it.
  }).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "destroy"));

/** OpenBao's content, as the lab's later stack declares it. */
const content = (f: Fixture) =>
  Effect.gen(function* () {
    const approle = yield* OpenBao.AuthMethod("approle", { path: "approle", type: "approle" });
    const kv = yield* OpenBao.SecretsMount("kv", { path: "kv", type: "kv-v2" });
    const backup = yield* Secrets.BackupLogin("backup-login", {
      server: { directory: "/opt/openbao", host: f.guest.address },
      mount: approle.path,
    });
    // The seeded secret: its first read waits for the new kv-v2 engine to be ready.
    const seeded = yield* OpenBao.GeneratedSecret("seeded", {
      mount: kv.path,
      path: "seeded",
      keys: { value: {} },
    });
    return { roleId: backup.role.roleId, seeded: seeded.values };
  }).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "destroy"));

/** `sys/health`'s status: 200 open and active, 501 not initialised, 503 sealed. */
const health = (f: Fixture) =>
  Process.run("curl", [
    "--silent",
    "--output",
    "/dev/null",
    "--max-time",
    "5",
    "--write-out",
    "%{http_code}",
    `http://${f.guest.address}:${port}/v1/sys/health`,
  ]);

class Unexpected extends Schema.TaggedError<Unexpected, { readonly brand: unique symbol }>()(
  "Unexpected",
  { message: Schema.String },
) {}

const healthIs = (f: Fixture, status: string) =>
  health(f).pipe(
    Effect.filterOrFail(
      (found) => found === status,
      (found) => Unexpected.make({ message: `sys/health answered ${found}, not ${status}` }),
    ),
    eventually(),
  );

/** A client of the server with `token`. */
const baoWith = (f: Fixture, token: Redacted.Redacted) =>
  OpenBao.OpenBaoClient.make.pipe(
    Effect.provideService(
      OpenBao.Credentials,
      Effect.succeed({ address: `http://${f.guest.address}:${port}`, token }),
    ),
    Effect.provideService(HttpClient.HttpClient, f.http),
  );

const Token = Schema.Struct({ auth: Schema.Struct({ client_token: Schema.String }) });
const Kv = Schema.Struct({ data: Schema.Record(Schema.String, Schema.String) });

/** With the root token: the deploy policy and a token with it, for the providers; then the root token is revoked. */
const deployToken = (f: Fixture, root: Redacted.Redacted) =>
  Effect.gen(function* () {
    const bao = yield* baoWith(f, root);
    yield* bao.write(
      "sys/policies/acl/deploy",
      "writing the deploy policy",
      { policy: deployPolicy },
      "PUT",
    );
    const made = yield* bao.request({
      method: "POST",
      path: "auth/token/create-orphan",
      operation: "making the deploy token",
      body: { policies: ["deploy"], ttl: "2h" },
    });
    const token = yield* Schema.decodeUnknownEffect(Token)(made);
    return Redacted.make(token.auth.client_token);
  });

const dumpDirectory = "/var/tmp/openbao-dump";

/** Runs the backup's dump as the nightly job does, into `dumpDirectory`. */
const dump = (f: Fixture) =>
  Dev.inGuest(
    f.guest,
    `rm -rf ${dumpDirectory} && mkdir ${dumpDirectory} && DUMP=${dumpDirectory} && export DUMP && ${Secrets.snapshotDump({ container: "openbao", directory: "/opt/openbao" })}`,
  );

test.provider(
  "OpenBao comes up alone and uninitialised, opens itself after a restart, and its backup's snapshot brings its data back into a new one after the old is lost; destroy leaves nothing",
  (stack) =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const name = { host: f.guest.address, name: "openbao" };
      const onGuest = Effect.provideService(SshClient, f.client);
      yield* Effect.gen(function* () {
        yield* stack.destroy();
        const before = yield* leftovers(f.guest);

        const first = yield* stack.deploy(server(f));
        yield* healthIs(f, "501");
        const firstInit = yield* Secrets.initialize(name).pipe(onGuest);
        yield* healthIs(f, "200");
        const deploy = yield* deployToken(f, firstInit.rootToken);
        yield* Ref.set(connection, { address: `http://${f.guest.address}:${port}`, token: deploy });
        // Seeded data, then the backup's dump as the nightly job runs it.
        const declared = yield* f.content.deploy(content(f));
        const seeded = yield* Effect.fromNullishOr(declared.seeded["value"]).pipe(
          Effect.map(Redacted.value),
        );
        const bao = yield* baoWith(f, deploy);
        yield* dump(f);
        const size = yield* Dev.inGuest(f.guest, `stat -c %s ${dumpDirectory}/openbao.snap`);
        expect(Number(size)).toBeGreaterThan(0);
        // Written after the snapshot: the restore takes it away.
        yield* bao.write("kv/data/later", "writing a later secret", { data: { value: "later" } });

        // A restart opens it again by itself.
        yield* Dev.inGuest(f.guest, "docker restart openbao");
        yield* healthIs(f, "200");
        const afterRestart = yield* bao.read("kv/data/seeded", "reading the seeded secret", Kv);
        expect(afterRestart?.data["value"]).toBe(seeded);
        // The backup's login works in the container alone: its role ID opens nothing from here, nor does a token taken
        // with it there, which reads no secret there either.
        const roleId = yield* Dev.inGuest(f.guest, "cat /opt/openbao/backup-role-id");
        const login = yield* Effect.flip(
          bao.write("auth/approle/login", "logging in from here", { role_id: roleId }),
        );
        expect(String(login)).toContain("unauthorized by CIDR restrictions");
        const inside = `docker exec -e BAO_ADDR=http://127.0.0.1:${port}`;
        const backupToken = yield* Dev.inGuest(
          f.guest,
          `${inside} openbao bao write -field=token auth/approle/login role_id=${roleId}`,
        );
        const secret = yield* Dev.execInGuest(
          f.guest,
          `${inside} -e BAO_TOKEN=${backupToken} openbao bao read kv/data/seeded`,
        );
        expect(secret.stderr).toContain("permission denied");
        const elsewhere = yield* baoWith(f, Redacted.make(backupToken)).pipe(
          Effect.flatMap((client) =>
            client.read(
              "sys/storage/raft/snapshot",
              "reading a snapshot from here",
              Schema.Unknown,
            ),
          ),
          Effect.flip,
        );
        expect(elsewhere).toBeInstanceOf(OpenBao.OpenBaoForbidden);

        // Its seal key only in its secret file, in a folder only root may enter; the root token nowhere.
        const secrets = { "seal key": sealKey, "root token": firstInit.rootToken };
        const leaked = yield* leaks({ guest: f.guest, stack, secrets });
        expect(leaked).toEqual([]);
        const keyFiles = yield* Dev.inGuest(
          f.guest,
          "stat -c '%n %a %u:%g' /opt/openbao-secrets /opt/openbao-secrets/*",
        );
        expect(Str.split(keyFiles, "\n")).toEqual([
          "/opt/openbao-secrets 700 0:0",
          "/opt/openbao-secrets/seal_key 444 0:0",
        ]);

        // Lost: the container and its data. Built again from nothing, it is a new OpenBao.
        yield* Dev.inGuest(
          f.guest,
          `docker rm -f openbao && docker volume rm ${first.data.volume.name}`,
        );
        yield* stack.deploy(server(f));
        yield* healthIs(f, "501");
        const second = yield* Secrets.initialize(name).pipe(onGuest);
        yield* healthIs(f, "200");
        // The new root token puts the snapshot back; afterwards the snapshot's tokens hold, the deploy token too.
        yield* Secrets.restoreSnapshot(name, {
          snapshot: `${dumpDirectory}/openbao.snap`,
          token: second.rootToken,
        }).pipe(onGuest);
        yield* healthIs(f, "200");
        const restored = yield* bao
          .read("kv/data/seeded", "reading the seeded secret", Kv)
          .pipe(eventually());
        expect(restored?.data["value"]).toBe(seeded);
        const later = yield* bao.read("kv/data/later", "reading the later secret", Kv);
        expect(later).toBeUndefined();
        // The new OpenBao's root token went with it.
        const stale = yield* baoWith(f, second.rootToken).pipe(
          Effect.flatMap((client) =>
            client.read("sys/policies/acl/deploy", "reading as the new root", Schema.Unknown),
          ),
          Effect.flip,
        );
        expect(stale).toBeInstanceOf(OpenBao.OpenBaoForbidden);
        // The content stack finds what it declared, and the backup's login works again.
        yield* f.content.deploy(content(f));
        yield* dump(f);
        yield* Dev.inGuest(f.guest, `rm -rf ${dumpDirectory}`);

        yield* f.content.deploy(Effect.succeed({}));
        yield* stack.destroy();
        const after = yield* leftovers(f.guest);
        expect(after).toEqual(before);
      }).pipe(
        // A failed run removes what it deployed too, while the guest is still there.
        Effect.onError(() =>
          f.content
            .deploy(Effect.void)
            .pipe(Effect.ignore, Effect.andThen(stack.destroy()), Effect.ignore),
        ),
      );
    }),
);
