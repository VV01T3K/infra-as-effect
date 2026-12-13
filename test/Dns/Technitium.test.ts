/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// Two Technitium servers on two dev guests as the lab runs them, made a cluster by the Technitium provider: both
// answer DNS for a zone set up on the primary, over the web service's certificate from a CA made for the run.
import { expect } from "bun:test";
import * as Docker from "@alchemy.run/docker";
import { DockerEnvironment } from "@alchemy.run/docker/Docker";
import * as Test from "@alchemy.run/test/Bun";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Arr from "effect/Array";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Data from "../../src/Backups/Data.ts";
import * as Dns from "../../src/Dns/index.ts";
import * as Process from "../../src/lib/Process.ts";
import { CertificateAuthority } from "../../src/lib/Ssh/CertificateAuthority.ts";
import { makeIdentity, type Options, SshClient } from "../../src/lib/Ssh/SshClient.ts";
import * as DockerSsh from "../../src/providers/Docker/index.ts";
import * as Host from "../../src/providers/Host/index.ts";
import * as Technitium from "../../src/providers/Technitium/index.ts";
import type { Target } from "../../src/Target.ts";
import * as Dev from "../fixtures/DevGuests.ts";
import { docker, eventually } from "../fixtures/Docker.ts";
import * as Nodes from "../providers/Technitium/nodes.ts";

const password = Redacted.make(`test-${SecureRandom.uuidV4Unsafe()}`);
const domain = "dns.test.invalid";
const login = Deferred.makeUnsafe<Options>();
const dockerConfig = Deferred.makeUnsafe<string>();
const ca = Deferred.makeUnsafe<string>();

const { test, beforeAll } = Test.make({
  providers: Layer.mergeAll(
    DockerSsh.providers(),
    Host.providers(),
    Technitium.providers().pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(
            Technitium.Credentials,
            Effect.succeed({ username: Nodes.username, password }),
          ),
          ca.pipe(
            Deferred.await,
            Effect.map(Nodes.requestInit),
            Layer.effect(FetchHttpClient.RequestInit),
          ),
        ),
      ),
    ),
  ).pipe(
    Layer.provide(
      login.pipe(Deferred.await, Effect.flatMap(SshClient.make), Layer.effect(SshClient)),
    ),
    Layer.provide(
      dockerConfig.pipe(
        Deferred.await,
        Effect.map((directory) => ({ DOCKER_CONFIG: directory })),
        Layer.effect(DockerEnvironment),
      ),
    ),
    Layer.orDie,
  ),
});

const openssl = (args: ReadonlyArray<string>) => Process.run("openssl", args);

/** A certificate for `name` at `address` from the run's CA, as PKCS#12 without a password, in base64. */
const certificateFor = Effect.fnUntraced(function* (
  directory: string,
  name: string,
  address: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = (suffix: string) => path.join(directory, `${name}.${suffix}`);
  const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes"];
  yield* openssl([
    "req",
    ...ec,
    "-keyout",
    file("key"),
    "-out",
    file("csr"),
    "-subj",
    `/CN=${name}.${domain}`,
  ]);
  yield* fs.writeFileString(file("ext"), `subjectAltName=DNS:${name}.${domain},IP:${address}\n`);
  yield* openssl([
    "x509",
    "-req",
    "-in",
    file("csr"),
    "-CA",
    path.join(directory, "ca.pem"),
    "-CAkey",
    path.join(directory, "ca.key"),
    "-CAcreateserial",
    "-out",
    file("pem"),
    "-days",
    "1",
    "-extfile",
    file("ext"),
  ]);
  yield* openssl([
    "pkcs12",
    "-export",
    "-out",
    file("pfx"),
    "-inkey",
    file("key"),
    "-in",
    file("pem"),
    "-passout",
    "pass:",
  ]);
  const pfx = yield* fs.readFile(file("pfx"));
  yield* fs.remove(file("key"));
  yield* fs.remove(file("pfx"));
  return Redacted.make(Buffer.from(pfx).toString("base64"));
});

const fixture = beforeAll(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const authority = yield* CertificateAuthority.makeLocal;
    const stage = yield* Dev.make({ name: "dns-technitium", guests: 2 }).pipe(
      Effect.provideService(CertificateAuthority, authority),
    );
    const [first, second] = yield* Effect.fromOption(
      Option.all([Arr.get(stage.guests, 0), Arr.get(stage.guests, 1)]),
    );
    const identity = yield* makeIdentity({ principals: ["root"], validity: "1 hour" }).pipe(
      Effect.provideService(CertificateAuthority, authority),
    );
    yield* Deferred.succeed(login, { identity, knownHosts: stage.knownHosts, user: "root" });
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "iae-technitium-test-" });
    const config = path.join(directory, "docker");
    yield* fs.makeDirectory(config);
    yield* Deferred.succeed(dockerConfig, config);
    yield* openssl([
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-keyout",
      path.join(directory, "ca.key"),
      "-out",
      path.join(directory, "ca.pem"),
      "-days",
      "1",
      "-subj",
      "/CN=iae-technitium-server-test-ca",
    ]);
    const caPem = yield* fs.readFileString(path.join(directory, "ca.pem"));
    yield* Deferred.succeed(ca, caPem);
    const guests = [
      {
        guest: first,
        name: "ns1",
        certificate: yield* certificateFor(directory, "ns1", first.address),
      },
      {
        guest: second,
        name: "ns2",
        certificate: yield* certificateFor(directory, "ns2", second.address),
      },
    ];
    // Another certificate for the first server, put in place by hand.
    const drifted = yield* certificateFor(directory, "drifted", first.address);
    yield* fs.remove(path.join(directory, "ca.key"));
    return { guests, drifted };
  }),
  { timeout: 300_000 },
);

type Fixture = Effect.Success<typeof fixture>;

const target = (guest: Dev.Guest, id: string) =>
  Docker.Context(id, { docker: `host=ssh://root@${guest.address}` }).pipe(
    Effect.map((context): Target => ({ host: guest.address, context })),
  );

/** Both servers, the cluster over them, and a zone with a record. */
const lab = (f: Fixture, www: string) =>
  Effect.gen(function* () {
    const servers = yield* Effect.forEach(
      f.guests,
      ({ guest, name, certificate }) =>
        Effect.gen(function* () {
          return yield* Dns.TechnitiumServer(name, {
            target: yield* target(guest, `engine-${name}`),
            name,
            domain,
            address: guest.address,
            adminPassword: password,
            certificate,
            backup: Data.exempt("a test's DNS server; the cluster's settings are declared in code"),
          });
        }),
      { concurrency: 1 },
    );
    const cluster = yield* Technitium.Cluster("dns", {
      domain,
      nodes: Arr.map(servers, (server) => server.node),
    });
    const zone = yield* Technitium.Zone("app", {
      cluster,
      name: "app.test.invalid",
      type: "Primary",
    });
    yield* Technitium.Record("www", {
      cluster,
      zone: zone.name,
      name: "www",
      type: "A",
      value: www,
    });
    return { primary: cluster.primary };
  }).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "destroy"));

const inGuest = (guest: Dev.Guest, script: string) =>
  docker(["exec", guest.name, "sh", "-c", script]).pipe(Effect.map(Str.trim));

class Unexpected extends Schema.TaggedError<Unexpected, { readonly brand: unique symbol }>()(
  "Unexpected",
  { message: Schema.String },
) {}

/** The subject of the certificate the web service on `guest` serves. */
const servedSubject = (guest: Dev.Guest) =>
  Process.run(
    "openssl",
    ["s_client", "-connect", `${guest.address}:${Dns.webPort}`, "-servername", `ns1.${domain}`],
    { stdin: "" },
  ).pipe(
    Effect.flatMap((answer) =>
      Process.run("openssl", ["x509", "-noout", "-subject", "-nameopt", "RFC2253"], {
        stdin: answer,
      }),
    ),
    Effect.map(Str.trim),
  );

const leftovers = (guest: Dev.Guest) =>
  Effect.all(
    {
      containers: inGuest(guest, "docker ps -a --format '{{.Names}}'"),
      volumes: inGuest(guest, "docker volume ls -q"),
      files: inGuest(guest, "ls -A /opt"),
    },
    { concurrency: 1 },
  );

test.provider(
  "two Technitium servers come up on their guests with the run's certificate, join one cluster, and both answer for a zone set on the primary; the password is only a secret file; a certificate changed on the host is put back; destroy leaves nothing",
  (stack) =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const guests = Arr.map(f.guests, ({ guest }) => guest);
      yield* Effect.gen(function* () {
        yield* stack.destroy();
        const before = yield* Effect.forEach(guests, leftovers, { concurrency: 1 });

        const deployed = yield* stack.deploy(lab(f, "10.9.8.7"));
        expect(deployed.primary).toBe("ns1");
        for (const guest of guests) {
          const answer = yield* Nodes.resolve4(guest.address, "www.app.test.invalid").pipe(
            Effect.filterOrFail(Arr.isReadonlyArrayNonEmpty),
            eventually({ within: "60 seconds" }),
          );
          expect(answer).toEqual(["10.9.8.7"]);
          // In a secret file only: never in the container's environment.
          const environment = yield* inGuest(
            guest,
            "docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' technitium",
          );
          expect(environment).not.toContain(Redacted.value(password));
          const secrets = yield* inGuest(
            guest,
            "stat -c '%n %a %u:%g' /opt/technitium-secrets /opt/technitium-secrets/*",
          );
          expect(Str.split(secrets, "\n")).toEqual([
            "/opt/technitium-secrets 700 0:0",
            "/opt/technitium-secrets/admin_password 444 0:0",
            "/opt/technitium-secrets/node.pfx 444 0:0",
            "/opt/technitium-secrets/node.pfx.base64 444 0:0",
          ]);
        }

        // Its certificate changed on the host and Technitium restarted: it serves that one. A deploy puts the file back
        // and a new container reads it.
        const first = yield* Effect.fromOption(Arr.head(guests));
        const serving = (name: string) =>
          servedSubject(first).pipe(
            Effect.filterOrFail(Str.startsWith(`subject=CN=${name}.`), (subject) =>
              Unexpected.make({ message: `the web service serves ${subject}, not ${name}'s` }),
            ),
            eventually({ within: "2 minutes" }),
          );
        yield* serving("ns1");
        // The certificate (with its key) on standard input, never in a command line an error could print.
        yield* docker(
          [
            "exec",
            "--interactive",
            first.name,
            "sh",
            "-c",
            "base64 -d > /opt/technitium-secrets/node.pfx.new && chmod 0444 /opt/technitium-secrets/node.pfx.new && mv /opt/technitium-secrets/node.pfx.new /opt/technitium-secrets/node.pfx && docker restart technitium >/dev/null",
          ],
          { stdin: Redacted.value(f.drifted) },
        );
        yield* serving("drifted");
        yield* stack.deploy(lab(f, "10.9.8.7"));
        yield* serving("ns1");

        yield* stack.destroy();
        const after = yield* Effect.forEach(guests, leftovers, { concurrency: 1 });
        expect(after).toEqual(before);
      }).pipe(
        // A failed run removes what it deployed too, while the guests are still there.
        Effect.onError(() => stack.destroy().pipe(Effect.ignore)),
      );
    }),
  { timeout: 900_000 },
);
