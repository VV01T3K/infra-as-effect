/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// Traefik and CrowdSec in a dev guest with a backend, and Pebble as the ACME server on an internal network: nothing
// reaches a real ACME server or the lab.
import { expect } from "bun:test";
import * as Docker from "@alchemy.run/docker";
import { DockerEnvironment } from "@alchemy.run/docker/Docker";
import * as Test from "@alchemy.run/test/Bun";
import * as Plan from "alchemy/Plan";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Inventory from "../../src/Inventory.ts";
import * as DockerImage from "../../src/lib/DockerImage.ts";
import * as Process from "../../src/lib/Process.ts";
import { CertificateAuthority } from "../../src/lib/Ssh/CertificateAuthority.ts";
import { makeIdentity, type Options, SshClient } from "../../src/lib/Ssh/SshClient.ts";
import * as DockerSsh from "../../src/providers/Docker/index.ts";
import * as Host from "../../src/providers/Host/index.ts";
import * as Proxy from "../../src/Proxy/index.ts";
import { type PinnedImage, pinnedImage, type Target } from "../../src/Target.ts";
import * as Acme from "../fixtures/Acme.ts";
import * as Dev from "../fixtures/DevGuests.ts";
import { addressOn, eventually } from "../fixtures/Docker.ts";
import * as FixtureStack from "../fixtures/Stack.ts";
import * as Tls from "../fixtures/Tls.ts";

/** How long LAN routes trust a clean answer from CrowdSec in this test. */
const lanCacheSeconds = 5;

const whoami: PinnedImage = {
  name: "docker.io/traefik/whoami",
  tag: "v1.12.0@sha256:c4717a8d1f0134a7444e24f881160e033991f23027c6c5a9a3f8fd22e70d1d44",
};
const coredns: PinnedImage = {
  name: "docker.io/coredns/coredns",
  tag: "1.15.0@sha256:0a9d8c8ddf34347eb59aad9a8784f0710de88d6d112726d11d271f9bc6daca26",
};
const ref = (image: PinnedImage) => `${image.name}:${image.tag}`;

/**
 * Cloudflare's edge as the guest's resolver answers it: two regions (cloudflared wants at least two) at an address
 * with no route. cloudflared keeps retrying them, as when Cloudflare can't be reached; a lookup that fails instead
 * makes it give up and exit. Every other name goes to the stage network's Docker resolver.
 */
const edgeZone = Arr.join(
  [
    "argotunnel.com {",
    "  template IN SRV {",
    '    answer "{{ .Name }} 60 IN SRV 1 1 7844 region1.v2.argotunnel.com."',
    '    answer "{{ .Name }} 60 IN SRV 1 1 7844 region2.v2.argotunnel.com."',
    "  }",
    "  template IN A {",
    '    answer "{{ .Name }} 60 IN A 192.0.2.1"',
    "  }",
    "}",
    ". {",
    "  forward . 127.0.0.11",
    "}",
    "",
  ],
  "\n",
);

const login = Deferred.makeUnsafe<Options>();
// The Docker contexts go to a config of the run's own, not this computer's ~/.docker.
const dockerConfig = Deferred.makeUnsafe<string>();

const { test, beforeAll } = Test.make({
  providers: Layer.mergeAll(DockerSsh.providers(), Host.providers()).pipe(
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

const fixture = beforeAll(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const ca = yield* CertificateAuthority.makeLocal;
    // Opened before `Dev.make` so a killed run's `edge-dns` container is removed before `stage.network`.
    const dnsStack = yield* FixtureStack.make("proxy-edge-dns", Docker.providers());
    const stage = yield* Dev.make({ name: "proxy", guests: 1 }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );
    const guest = yield* Effect.fromOption(Arr.get(stage.guests, 0));
    yield* resolveEdge(dnsStack, stage, guest);
    const identity = yield* makeIdentity({ principals: ["root"], validity: "1 hour" }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );
    yield* Deferred.succeed(login, { identity, knownHosts: stage.knownHosts, user: "root" });
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "iae-proxy-test-" });
    const config = path.join(directory, "docker");
    yield* fs.makeDirectory(config);
    yield* Deferred.succeed(dockerConfig, config);

    const pebbleCa = yield* Acme.pebbleCa;

    // A backend over HTTPS: whoami with a certificate from a CA of the run's, its files in the guest.
    const tls = path.join(directory, "tls");
    yield* fs.makeDirectory(tls);
    const backendCa = yield* Tls.makeCa(tls);
    const backend = yield* Tls.certificate({ directory: tls, name: secureName, addresses: [] });
    for (const [file, content] of [
      ["cert.pem", backend.certificate],
      ["key.pem", Redacted.value(backend.key)],
    ] as const) {
      yield* Process.run(
        "docker",
        [
          "exec",
          "-i",
          guest.name,
          "sh",
          "-c",
          `mkdir -p ${secureFiles} && cat > ${secureFiles}/${file}`,
        ],
        { stdin: content },
      );
    }
    return { guest, directory, pebbleCa, backendCa };
  }),
  { timeout: 300_000 },
);

/**
 * Makes `edgeZone` the guest's resolver by running CoreDNS on the stage's internal network on this computer's Docker
 * engine, avoiding a `docker save | docker load` into the guest. Registers a finalizer in the caller's scope (after
 * `Dev.make`) so `edge-dns` is removed before `stage.network` on teardown, while `dnsStack` itself opens before
 * `Dev.make` so a killed run's container is cleaned up first.
 */
const resolveEdge = Effect.fnUntraced(function* (
  dnsStack: Effect.Success<ReturnType<typeof FixtureStack.make<Docker.Providers>>>,
  stage: Dev.Stage,
  guest: Dev.Guest,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const image = yield* DockerImage.ensurePulled(ref(coredns));
  const name = `${stage.network}-edge-dns`;
  yield* fs.writeFileString(path.join(dnsStack.directory, "Corefile"), edgeZone);
  yield* Effect.addFinalizer(() => dnsStack.deploy(Effect.void).pipe(Effect.orDie));
  yield* dnsStack.deploy(
    Docker.Container("edge-dns", {
      name,
      image,
      command: ["-conf", "/etc/coredns/Corefile"],
      networks: [{ name: stage.network }],
      dnsSearch: ["."],
      volumes: [
        {
          hostPath: dnsStack.directory,
          containerPath: "/etc/coredns",
          readOnly: true,
        },
      ],
      stopTimeout: 0,
      start: true,
    }),
  );
  const dnsAddress = yield* addressOn(name, stage.network);
  yield* inGuest(guest, `printf 'nameserver ${dnsAddress}\\n' > /etc/resolv.conf`);
});

const bouncerKey = Redacted.make(`test-${SecureRandom.uuidV4Unsafe()}`);

/** The HTTPS backend's name, and where its certificate and key are in the guest. */
const secureName = "secure.backend.test";
const secureFiles = "/root/secure-backend";

/**
 * Every route sends to whoami, which answers with the request it got (its headers too): over HTTP, or over HTTPS
 * (`secure`) with a certificate from the run's CA, which `untrusted` names another CA for.
 */
type Routes = Readonly<Record<string, Inventory.Route<"whoami" | "secure" | "untrusted">>>;
const inventory = (routes: Routes, backendCa: string, otherCa: string) =>
  Inventory.make({
    domains: { public: "example.test", lan: "lab.example.test" },
    hosts: { apps: { address: "whoami" }, secure: { address: "secure" } },
    backends: {
      whoami: { host: "apps", port: 80 },
      secure: { host: "secure", port: 443, tls: { serverName: secureName, ca: backendCa } },
      untrusted: { host: "secure", port: 443, tls: { serverName: secureName, ca: otherCa } },
    },
    routes,
  });

const routes: Routes = {
  app: { backend: "whoami", exposure: "public" },
  admin: { backend: "whoami", exposure: "lan" },
  secure: { backend: "secure", exposure: "lan" },
  untrusted: { backend: "untrusted", exposure: "lan" },
};

/** The tunnel's private network in the guest, as the lab's `cloudflare_ingress`. */
const ingress = { subnet: "172.31.255.0/29", connector: "172.31.255.2", proxy: "172.31.255.3" };

/**
 * A well-formed tunnel token for a tunnel that doesn't exist: cloudflared starts with it and tries to reach
 * Cloudflare, which the guest has no way to.
 */
const tunnelToken = Redacted.make(
  Buffer.from(
    `{"a":"0123456789abcdef0123456789abcdef","t":"${SecureRandom.uuidV4Unsafe()}","s":"${Buffer.from(
      SecureRandom.uuidV4Unsafe(),
    ).toString("base64")}"}`,
  ).toString("base64"),
);

/**
 * The lab of this test in `guest`: Pebble and its DNS server, a backend, CrowdSec, Traefik. Its data goes with the
 * stack (`destroy`); real data stays (rule 7).
 */
const lab = (guest: Dev.Guest, pebbleCa: string, backendCa: string, labRoutes: Routes) =>
  Effect.gen(function* () {
    const engine = yield* Docker.Context("engine", { docker: `host=ssh://root@${guest.address}` });
    const target: Target = { host: guest.address, context: engine };

    const acme = yield* Acme.Pebble(target);

    const apps = yield* Docker.Network("apps", { context: engine, internal: true });
    const whoamiImage = yield* pinnedImage("whoami-image", whoami, target);
    yield* Docker.Container("whoami", {
      context: engine,
      image: whoamiImage,
      networks: [{ name: apps.name, aliases: ["whoami"] }],
      dnsSearch: ["."],
      start: true,
    });
    yield* Docker.Container("secure", {
      context: engine,
      image: whoamiImage,
      command: ["--port", "443", "--cert", "/certs/cert.pem", "--key", "/certs/key.pem"],
      volumes: [{ hostPath: secureFiles, containerPath: "/certs", readOnly: true }],
      networks: [{ name: apps.name, aliases: ["secure"] }],
      dnsSearch: ["."],
      start: true,
    });

    const crowdsec = yield* Proxy.CrowdSec("crowdsec", {
      target,
      bouncerKey,
      offline: true,
      // Long enough to outlast stopping CrowdSec, short enough to wait out (see the outage step).
      decisionCacheSeconds: lanCacheSeconds,
    });
    const traefik = yield* Proxy.Traefik("traefik", {
      target,
      // Pebble's CA is the other CA: it never signed the backend's certificate.
      inventory: inventory(labRoutes, backendCa, pebbleCa),
      acme: Acme.acme({ ca: pebbleCa, email: "admin@example.test" }),
      crowdsec: crowdsec.bouncer,
      networks: [acme.network, apps.name],
      tunnel: { token: tunnelToken, ...ingress },
    });
    return {
      crowdsec: crowdsec.container.name,
      traefik: traefik.container.name,
      cloudflared: traefik.cloudflared?.name ?? "",
      image: traefik.image.imageRef,
      pebble: acme.container,
    };
  }).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "destroy"));

/** Runs `script` in the guest without SSH: what the tests observe does not go through the providers. */
const inGuest = (guest: Dev.Guest, script: string) =>
  Process.run("docker", ["exec", guest.name, "sh", "-c", script]).pipe(Effect.map(Str.trim));

/** What the guest holds that the lab could leave behind. */
const leftovers = (guest: Dev.Guest) =>
  Effect.all(
    {
      containers: inGuest(guest, "docker ps -a --format '{{.Names}}'"),
      networks: inGuest(guest, "docker network ls --filter type=custom --format '{{.Name}}'"),
      volumes: inGuest(guest, "docker volume ls -q"),
      images: inGuest(guest, "docker images -a -q --no-trunc"),
      files: inGuest(guest, "ls -A /opt"),
    },
    { concurrency: 1 },
  );

class Unexpected extends Schema.TaggedError<Unexpected, { readonly brand: unique symbol }>()(
  "Unexpected",
  {
    message: Schema.String,
  },
) {}

interface Answer {
  readonly status: string;
  readonly body: string;
}

/**
 * Asks `https://<name>/` at the guest's address with curl, trusting only the PEM in `rootFile`: fails if the
 * handshake or the certificate does.
 */
const ask = (guest: Dev.Guest, rootFile: string, name: string) =>
  Process.run("curl", [
    "--silent",
    "--show-error",
    "--max-time",
    "5",
    "--cacert",
    rootFile,
    "--resolve",
    `${name}:443:${guest.address}`,
    "--write-out",
    "\n%{http_code}",
    `https://${name}/`,
  ]).pipe(
    Effect.map((output): Answer => {
      const lines = Str.split(output, "\n");
      return { status: Arr.lastNonEmpty(lines), body: Arr.join(Arr.dropRight(lines, 1), "\n") };
    }),
  );

/** Waits until `name` answers with `status`. */
const until = (guest: Dev.Guest, rootFile: string, name: string, status: string) =>
  eventually(
    ask(guest, rootFile, name).pipe(
      Effect.filterOrFail(
        (answer) => answer.status === status,
        (answer) =>
          Unexpected.make({ message: `${name} answered ${answer.status}, not ${status}` }),
      ),
    ),
  );

/** The resources a plan changes, with what it does to each. */
const changes = (plan: Plan.Plan) =>
  Record.fromEntries(
    Arr.flatMap(Plan.describePlan(plan).resources, (row) =>
      row.action === "noop" ? [] : [[row.logicalId, row.action] as const],
    ),
  );

test.provider(
  "Traefik serves the inventory's routes with Pebble's certificates, keeps them when a route is invalid, fails closed on public routes and open on LAN ones without CrowdSec, refuses a banned client, and leaves nothing",
  (stack) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { guest, directory, pebbleCa, backendCa } = yield* fixture;
      yield* stack.destroy();
      const before = yield* leftovers(guest);

      const deployed = yield* stack.deploy(lab(guest, pebbleCa, backendCa, routes));

      // Each secret is a file in a folder only root may enter, mounted into its container, and in no environment.
      const secretFiles = yield* inGuest(
        guest,
        "stat -c '%n %a %u:%g' /opt/*-secrets /opt/*-secrets/*",
      );
      expect(Str.split(secretFiles, "\n")).toEqual([
        "/opt/cloudflared-secrets 700 0:0",
        "/opt/crowdsec-secrets 700 0:0",
        "/opt/traefik-secrets 700 0:0",
        "/opt/cloudflared-secrets/token 444 0:0",
        "/opt/crowdsec-secrets/bouncer_key_traefik 444 0:0",
        "/opt/traefik-secrets/crowdsec-key 444 0:0",
      ]);
      const env = yield* inGuest(
        guest,
        "docker inspect --format '{{json .Config.Env}}' $(docker ps -aq)",
      );
      expect(env).toContain("TUNNEL_TOKEN_FILE=/run/secrets/token");
      const inEnv = Record.filter({ bouncerKey, tunnelToken }, (secret) =>
        Str.includes(Redacted.value(secret))(env),
      );
      expect(Record.keys(inEnv)).toEqual([]);

      // Pebble makes its root anew at each start; Traefik's container is the only client on Pebble's network.
      // Trusting it alone below proves the certificate is Pebble's.
      const root = yield* eventually(
        inGuest(
          guest,
          `docker exec ${deployed.traefik} wget -q -O - --no-check-certificate https://pebble:15000/roots/0`,
        ),
      );
      const rootFile = path.join(directory, "pebble-root.pem");
      yield* fs.writeFileString(rootFile, `${root}\n`);

      const app = yield* until(guest, rootFile, "app.example.test", "200");
      expect(app.body).toContain("Host: app.example.test");
      const admin = yield* until(guest, rootFile, "admin.lab.example.test", "200");
      expect(admin.body).toContain("Host: admin.lab.example.test");
      // Over HTTPS to a backend whose certificate comes from the CA its route trusts; another CA is refused.
      const secure = yield* until(guest, rootFile, "secure.lab.example.test", "200");
      expect(secure.body).toContain("Host: secure.lab.example.test");
      const untrusted = yield* ask(guest, rootFile, "untrusted.lab.example.test");
      expect(untrusted.status).toBe("500");
      const firstAdmin = yield* Clock.currentTimeMillis;
      const issuer = yield* Process.run("sh", [
        "-c",
        `openssl s_client -connect ${guest.address}:443 -servername app.example.test </dev/null 2>/dev/null | openssl x509 -noout -issuer -ext subjectAltName`,
      ]);
      expect(issuer).toContain("Pebble Intermediate CA");
      expect(issuer).toContain("DNS:*.example.test");
      // A name under no wildcard is refused at the handshake.
      const unknown = yield* Effect.flip(ask(guest, rootFile, "app.elsewhere.test"));
      expect(unknown.message).toContain("curl");

      // Nothing changed: the second plan is empty.
      const again = yield* stack.plan(lab(guest, pebbleCa, backendCa, routes));
      expect(changes(again)).toEqual({});

      // cloudflared runs, tries to reach Cloudflare's edge and can't (the guest has no way out), and reaches its
      // origin: Traefik at its fixed address, the route's name as the TLS server name, as the tunnel's routes dial it.
      const state = yield* inGuest(
        guest,
        `docker inspect --format '{{.State.Running}} {{.RestartCount}}' ${deployed.cloudflared}`,
      );
      expect(state).toBe("true 0");
      // A failed dial of the edge address `edgeZone` gives: one line names both.
      yield* eventually(
        inGuest(guest, `docker logs ${deployed.cloudflared} 2>&1`).pipe(
          Effect.filterOrFail(
            (logs) => /ERR .*192\.0\.2\.1/.test(logs),
            () => Unexpected.make({ message: "cloudflared has not failed to reach the edge yet" }),
          ),
        ),
      );
      /** Asks a public route from inside cloudflared's network, the name pointed at Traefik's address. */
      const throughConnector = (headers: ReadonlyArray<string>) =>
        inGuest(
          guest,
          Arr.join(
            [
              // Traefik's image, as the guest has it: its busybox wget.
              "hosts=$(mktemp)",
              `printf '${ingress.proxy} app.example.test\\n' > "$hosts"`,
              `out=$(docker run --rm --network container:${deployed.cloudflared} -v "$hosts:/etc/hosts:ro" --entrypoint wget $(docker inspect --format '{{.Image}}' ${deployed.traefik}) -q -O - --no-check-certificate ${Arr.join(
                Arr.map(headers, (header) => `--header '${header}'`),
                " ",
              )} https://app.example.test/ 2>&1); status=$?`,
              'rm -f "$hosts"',
              // A refusal's status goes to standard error, which the failure reports.
              'if [ $status -eq 0 ]; then echo "$out"; else echo "$out" >&2; fi',
              "exit $status",
            ],
            "; ",
          ),
        );
      const viaTunnel = yield* eventually(throughConnector(["X-Forwarded-For: 203.0.113.7"]));
      // From the connector, forwarded headers are kept.
      expect(viaTunnel).toContain("X-Forwarded-For: 203.0.113.7");

      // An invalid route fails the plan; Traefik's routes stay as they were, and it serves them.
      const routesOnGuest = () => inGuest(guest, "sha256sum /opt/traefik/dynamic/routes.yml");
      const routesBefore = yield* routesOnGuest();
      const invalid: unknown = yield* Effect.flip(
        stack.plan(
          lab(guest, pebbleCa, backendCa, {
            ...routes,
            "New Route": { backend: "whoami", exposure: "public" },
          }),
        ),
      );
      expect(invalid).toBeInstanceOf(Inventory.InvalidRoutes);
      expect(String(invalid)).toContain(`"New Route" is not a DNS label`);
      const routesAfter = yield* routesOnGuest();
      expect(routesAfter).toBe(routesBefore);
      const stillApp = yield* until(guest, rootFile, "app.example.test", "200");
      expect(stillApp.body).toContain("Host: app.example.test");

      // A new route only rewrites the routes file: Traefik reads it without a restart.
      const containerId = () =>
        inGuest(guest, `docker inspect --format '{{.Id}}' ${deployed.traefik}`);
      const idBefore = yield* containerId();
      const withNew: Routes = { ...routes, new: { backend: "whoami", exposure: "public" } };
      const adding = yield* stack.plan(lab(guest, pebbleCa, backendCa, withNew));
      expect(changes(adding)).toEqual({ routes: "update" });
      yield* stack.deploy(lab(guest, pebbleCa, backendCa, withNew));
      const added = yield* until(guest, rootFile, "new.example.test", "200");
      expect(added.body).toContain("Host: new.example.test");
      const idAfter = yield* containerId();
      expect(idAfter).toBe(idBefore);

      // Its static settings changed on the host and Traefik restarted: the connector's forwarded headers are replaced.
      // A deploy puts the file back and a new container reads it.
      yield* inGuest(
        guest,
        `sed -i 's|${ingress.connector}/32|192.0.2.1/32|' /opt/traefik/traefik.yml && docker restart ${deployed.traefik} >/dev/null`,
      );
      const kept = (want: boolean) =>
        throughConnector(["X-Forwarded-For: 203.0.113.7"]).pipe(
          Effect.filterOrFail(
            (body) => Str.includes("X-Forwarded-For: 203.0.113.7")(body) === want,
            () =>
              Unexpected.make({
                message: `the connector's forwarded headers are not ${want ? "kept" : "replaced"} yet`,
              }),
          ),
          eventually,
        );
      yield* kept(false);
      yield* stack.deploy(lab(guest, pebbleCa, backendCa, withNew));
      const restoredViaTunnel = yield* kept(true);
      expect(restoredViaTunnel).toContain("X-Forwarded-For: 203.0.113.7");

      // CrowdSec stopped: the public route refuses at once, the LAN route still answers. The client was just let in
      // on the LAN route, whose cache must not let it in on the public one. Ensure the earlier `admin` check's entry
      // has expired so `lanBefore` always writes a fresh one.
      const beforeWarm = yield* Clock.currentTimeMillis;
      const waitForExpiry = (lanCacheSeconds + 1) * 1000 - (beforeWarm - firstAdmin);
      if (waitForExpiry > 0) yield* Effect.sleep(Duration.millis(waitForExpiry));
      const warmed = yield* Clock.currentTimeMillis;
      const lanBefore = yield* ask(guest, rootFile, "admin.lab.example.test");
      expect(lanBefore.status).toBe("200");
      yield* inGuest(guest, `docker stop ${deployed.crowdsec}`);
      const publicWithout = yield* ask(guest, rootFile, "app.example.test");
      expect(publicWithout.status).toBe("403");
      // The bouncer's TTL map truncates expiry to whole seconds, so the entry is guaranteed live for
      // `(lanCacheSeconds - 1)` seconds after it was written.
      const refused = yield* Clock.currentTimeMillis;
      expect(refused - warmed).toBeLessThan((lanCacheSeconds - 1) * 1000);
      // Past the LAN cache, so the LAN route asks CrowdSec and lets the request through when it can't answer.
      yield* Effect.sleep(`${lanCacheSeconds + 1} seconds`);
      const lanWithout = yield* ask(guest, rootFile, "admin.lab.example.test");
      expect(lanWithout.status).toBe("200");
      yield* inGuest(guest, `docker start ${deployed.crowdsec}`);
      yield* until(guest, rootFile, "app.example.test", "200");

      // A banned client is refused on the public route. Its address is the one Traefik sees, as whoami reports.
      const seen = yield* ask(guest, rootFile, "app.example.test");
      const forwardedFor = yield* Effect.fromOption(
        Arr.findFirst(Str.split(seen.body, "\n"), Str.startsWith("X-Forwarded-For: ")),
      );
      const client = Str.trim(Str.slice(17)(forwardedFor));
      yield* eventually(
        inGuest(
          guest,
          `docker exec ${deployed.crowdsec} cscli decisions add --ip ${client} --duration 1h --reason test`,
        ),
      );
      const banned = yield* ask(guest, rootFile, "app.example.test");
      expect(banned.status).toBe("403");

      // Behind the tunnel the client is CF-Connecting-IP: a banned one is refused, another let through.
      yield* inGuest(
        guest,
        `docker exec ${deployed.crowdsec} cscli decisions add --ip 203.0.113.9 --duration 1h --reason test`,
      );
      const bannedViaTunnel = yield* Effect.flip(
        throughConnector(["CF-Connecting-IP: 203.0.113.9"]),
      );
      expect(bannedViaTunnel.message).toContain("403");
      const otherViaTunnel = yield* throughConnector(["CF-Connecting-IP: 203.0.113.10"]);
      expect(otherViaTunnel).toContain("Host: app.example.test");

      yield* stack.destroy();
      const after = yield* leftovers(guest);
      expect(after).toEqual(before);
      // The image built on this computer is gone too.
      const image = yield* Process.exec("docker", ["image", "inspect", deployed.image]);
      expect(image.exitCode).not.toBe(0);
    }).pipe(
      // A failed run removes what it deployed too, while the guest is still there.
      Effect.onError(() => stack.destroy().pipe(Effect.ignore)),
    ),
  { timeout: 600_000 },
);
