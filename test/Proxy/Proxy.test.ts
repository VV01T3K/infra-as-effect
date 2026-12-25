/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// Traefik and CrowdSec in a dev guest with a backend, and Pebble as the ACME server on an internal network: nothing
// reaches a real ACME server or the lab.
import { expect } from "bun:test";
import * as Docker from "@alchemy.run/docker";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Arr from "effect/Array";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Order from "effect/Order";
import * as Path from "effect/Path";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Inventory from "../../src/Inventory.ts";
import * as DockerImage from "../../src/lib/DockerImage.ts";
import * as Process from "../../src/lib/Process.ts";
import * as DockerSsh from "../../src/providers/Docker/index.ts";
import * as Host from "../../src/providers/Host/index.ts";
import * as Proxy from "../../src/Proxy/index.ts";
import { type PinnedImage, pinnedImage, type Target } from "../../src/Target.ts";
import * as Acme from "../fixtures/Acme.ts";
import * as Dev from "../fixtures/DevGuests.ts";
import { addressOn, eventually, imageRef, whoamiImage as whoami } from "../fixtures/Docker.ts";
import * as Test from "../fixtures/Harness.ts";
import * as FixtureStack from "../fixtures/Stack.ts";
import * as Tls from "../fixtures/Tls.ts";
import { confinementOf } from "./confinement.ts";

const coredns: PinnedImage = {
  name: "docker.io/coredns/coredns",
  tag: "1.15.0@sha256:0a9d8c8ddf34347eb59aad9a8784f0710de88d6d112726d11d271f9bc6daca26",
};
const ref = imageRef;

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
    "cftunnel.com {",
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

const harness = Dev.harness();

const { test, beforeAll } = Test.make({
  providers: Layer.mergeAll(DockerSsh.providers(), Host.providers()).pipe(
    Layer.provide(harness.layer),
    Layer.orDie,
  ),
});

const fixture = beforeAll(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Opened before `Dev.make` so a killed run's `edge-dns` container is removed before `stage.network`.
    const dnsStack = yield* FixtureStack.make("proxy-edge-dns", Docker.providers());
    const { stage, directory } = yield* harness.start({ name: "proxy", guests: 1 });
    const guest = yield* Effect.fromOption(Arr.get(stage.guests, 0));
    yield* resolveEdge(dnsStack, stage, guest);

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
  yield* Dev.inGuest(guest, `printf 'nameserver ${dnsAddress}\\n' > /etc/resolv.conf`);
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
const lab = (
  guest: Dev.Guest,
  pebbleCa: string,
  backendCa: string,
  labRoutes: Routes,
  /** CrowdSec's agent off (`CrowdSecProps.offline`). */
  offline = true,
) =>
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
      offline,
      // Longer than the test: a client let in on a LAN route stays so, and one never seen is asked about.
      decisionCacheSeconds: 3600,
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
      pebble: acme.container,
    };
  }).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "destroy"));

/** What the guest holds that the lab could leave behind. */
const leftovers = (guest: Dev.Guest) =>
  Effect.all(
    {
      containers: Dev.inGuest(guest, "docker ps -a --format '{{.Names}}'"),
      networks: Dev.inGuest(guest, "docker network ls --filter type=custom --format '{{.Name}}'"),
      volumes: Dev.inGuest(guest, "docker volume ls -q"),
      images: Dev.inGuest(guest, "docker images -a -q --no-trunc"),
      files: Dev.inGuest(guest, "ls -A /opt"),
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
const ask = (
  guest: Dev.Guest,
  rootFile: string,
  name: string,
  headers: ReadonlyArray<string> = [],
) =>
  Process.run("curl", [
    "--silent",
    "--show-error",
    "--max-time",
    "60",
    "--cacert",
    rootFile,
    "--resolve",
    `${name}:443:${guest.address}`,
    ...Arr.flatMap(headers, (header) => ["--header", header]),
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

/** The client's address as Traefik sees it and tells the backend. */
const addressSeen = (answer: Answer) =>
  Effect.fromOption(
    Arr.findFirst(Str.split(answer.body, "\n"), Str.startsWith("X-Forwarded-For: ")),
  ).pipe(Effect.map((line) => Str.trim(Str.slice(17)(line))));

/** A visitor's address, as Cloudflare's connector sends it. */
const visitor = (address: string) => [
  `CF-Connecting-IP: ${address}`,
  `X-Forwarded-For: ${address}`,
];

const collections =
  "crowdsecurity/traefik crowdsecurity/http-cve crowdsecurity/whitelist-good-actors";
const bait = "/bait";
/**
 * Makes CrowdSec's volume ready for its agent, which at its start installs `COLLECTIONS` from the internet: they are
 * there already, as local ones that hold nothing. In place of theirs, a parser of Traefik's log and a scenario of the
 * test's own: a client that asks for `bait` three times. The empty account keeps it from the Central API.
 */
const agentFiles = `set -e
cd /etc/crowdsec
for name in ${collections}; do
  rm -f "collections/\${name#*/}.yaml"
  printf 'name: %s\\ndescription: none\\n' "$name" > "collections/\${name#*/}.yaml"
done
for name in docker-logs cri-logs; do
  printf 'name: crowdsecurity/%s\\nfilter: "false"\\nonsuccess: next_stage\\nstatics: [{meta: none, value: none}]\\n' "$name" > "parsers/s00-raw/$name.yaml"
done
cat > parsers/s01-parse/test.yaml <<'EOF'
name: test/traefik
filter: "evt.Parsed.program == 'traefik'"
onsuccess: next_stage
statics:
  - meta: source_ip
    expression: JsonExtract(evt.Parsed.message, "ClientHost")
  - meta: path
    expression: JsonExtract(evt.Parsed.message, "RequestPath")
EOF
cat > scenarios/test.yaml <<'EOF'
type: leaky
name: test/bait
description: asks for the bait three times
filter: "evt.Meta.path == '${bait}'"
groupby: evt.Meta.source_ip
capacity: 2
leakspeed: 1h
blackhole: 1m
labels:
  remediation: true
EOF
: > online_api_credentials.yaml
yq -i '.api.server.online_client.credentials_path = "/etc/crowdsec/online_api_credentials.yaml"' config.yaml`;

test.provider(
  "Traefik serves the inventory's routes with Pebble's certificates, keeps them when a route is invalid, fails closed on public routes and open on LAN ones without CrowdSec, refuses a banned client whatever address it claims, bans by itself one its log shows probing, and leaves nothing",
  (stack) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { guest, directory, pebbleCa, backendCa } = yield* fixture;
      yield* stack.destroy();
      const before = yield* leftovers(guest);

      const deployed = yield* stack.deploy(lab(guest, pebbleCa, backendCa, routes));

      // Each secret is a file in a folder only root may enter, mounted into its container, and in no environment.
      const secretFiles = yield* Dev.inGuest(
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
      const env = yield* Dev.inGuest(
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
        Dev.inGuest(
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
      expect(FixtureStack.changes(again)).toEqual([]);

      // cloudflared runs, tries to reach Cloudflare's edge and can't (the guest has no way out), and reaches its
      // origin: Traefik at its fixed address, the route's name as the TLS server name, as the tunnel's routes dial it.
      const state = yield* Dev.inGuest(
        guest,
        `docker inspect --format '{{.State.Running}} {{.RestartCount}}' ${deployed.cloudflared}`,
      );
      expect(state).toBe("true 0");
      // Post-quantum only, it asks Cloudflare for its root certificate first: a failed dial of the address `edgeZone`
      // gives, one line naming both.
      yield* eventually(
        Dev.inGuest(guest, `docker logs ${deployed.cloudflared} 2>&1`).pipe(
          Effect.filterOrFail(
            (logs) => /Bootstrap request failed.*192\.0\.2\.1/.test(logs),
            () =>
              Unexpected.make({ message: "cloudflared has not failed to reach Cloudflare yet" }),
          ),
        ),
      );
      /** Asks a route from inside cloudflared's network, the name pointed at Traefik's address. */
      const throughConnector = (
        headers: ReadonlyArray<string>,
        name = "app.example.test",
        requestPath = "/",
      ) =>
        Dev.inGuest(
          guest,
          Arr.join(
            [
              // Traefik's image, as the guest has it: its busybox wget.
              "hosts=$(mktemp)",
              `printf '${ingress.proxy} ${name}\\n' > "$hosts"`,
              `out=$(docker run --rm --network container:${deployed.cloudflared} -v "$hosts:/etc/hosts:ro" --entrypoint wget $(docker inspect --format '{{.Image}}' ${deployed.traefik}) -q -O - --no-check-certificate ${Arr.join(
                Arr.map(headers, (header) => `--header '${header}'`),
                " ",
              )} https://${name}${requestPath} 2>&1); status=$?`,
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
      const routesOnGuest = () => Dev.inGuest(guest, "sha256sum /opt/traefik/dynamic/routes.yml");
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
        Dev.inGuest(guest, `docker inspect --format '{{.Id}}' ${deployed.traefik}`);
      const idBefore = yield* containerId();
      const withNew: Routes = { ...routes, new: { backend: "whoami", exposure: "public" } };
      const adding = yield* stack.plan(lab(guest, pebbleCa, backendCa, withNew));
      expect(FixtureStack.changes(adding)).toEqual(["traefik/routes (Host.File): update"]);
      yield* stack.deploy(lab(guest, pebbleCa, backendCa, withNew));
      const added = yield* until(guest, rootFile, "new.example.test", "200");
      expect(added.body).toContain("Host: new.example.test");
      const idAfter = yield* containerId();
      expect(idAfter).toBe(idBefore);

      // Its static settings changed on the host and Traefik restarted: the connector's forwarded headers are replaced.
      // A deploy puts the file back and a new container reads it.
      yield* Dev.inGuest(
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
          eventually(),
        );
      yield* kept(false);
      yield* stack.deploy(lab(guest, pebbleCa, backendCa, withNew));
      const restoredViaTunnel = yield* kept(true);
      expect(restoredViaTunnel).toContain("X-Forwarded-For: 203.0.113.7");

      const lanRoute = "admin.lab.example.test";

      // CrowdSec stopped: the public route refuses this client, though the LAN route let it in and holds that in its
      // cache. The LAN route lets in a client it has never asked CrowdSec about.
      yield* Dev.inGuest(guest, `docker stop ${deployed.crowdsec}`);
      const publicWithout = yield* ask(guest, rootFile, "app.example.test");
      expect(publicWithout.status).toBe("403");
      const lanWithout = yield* throughConnector(visitor("203.0.113.20"), lanRoute);
      expect(lanWithout).toContain(`Host: ${lanRoute}`);
      yield* Dev.inGuest(guest, `docker start ${deployed.crowdsec}`);
      const back = yield* until(guest, rootFile, "app.example.test", "200");

      // A client that doesn't come through the tunnel can't say it is another: the backend gets the address Traefik
      // sees, and once that one is banned, no claim gets it in.
      const client = yield* addressSeen(back);
      const claims = visitor("203.0.113.10");
      const claiming = yield* ask(guest, rootFile, "app.example.test", claims);
      const seen = yield* addressSeen(claiming);
      expect(seen).toBe(client);
      const ban = (address: string) =>
        Dev.inGuest(
          guest,
          `docker exec ${deployed.crowdsec} cscli decisions add --ip ${address} --duration 1h --reason test`,
        );
      yield* ban(client);
      const banned = yield* ask(guest, rootFile, "app.example.test");
      expect(banned.status).toBe("403");
      const bannedClaiming = yield* ask(guest, rootFile, "app.example.test", claims);
      expect(bannedClaiming.status).toBe("403");

      // Behind the tunnel the client is CF-Connecting-IP: a banned one is refused, on the LAN routes too, another let
      // through.
      yield* ban("203.0.113.9");
      for (const name of ["app.example.test", lanRoute]) {
        const refused = yield* Effect.flip(throughConnector(visitor("203.0.113.9"), name));
        expect(refused.message).toContain("403");
        const other = yield* throughConnector(visitor("203.0.113.10"), name);
        expect(other).toContain(`Host: ${name}`);
      }

      // With its agent, as in the lab, CrowdSec reads Traefik's log and bans a visitor that probes.
      yield* Dev.inGuest(guest, `docker exec -i ${deployed.crowdsec} bash`, agentFiles);
      const online = yield* stack.deploy(lab(guest, pebbleCa, backendCa, withNew, false));
      const environment = yield* Dev.inGuest(
        guest,
        `docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' ${online.crowdsec}`,
      );
      expect(Str.split(environment, "\n")).toContain(`COLLECTIONS=${collections}`);
      // Until CrowdSec answers again, the public route refuses everyone.
      yield* eventually(throughConnector(visitor("203.0.113.10")));
      yield* throughConnector(visitor("203.0.113.30"), "app.example.test", bait).pipe(
        Effect.ignore,
        Effect.andThen(
          Dev.inGuest(guest, `docker exec ${online.crowdsec} cscli decisions list -o raw`),
        ),
        Effect.filterOrFail(Str.includes("Ip:203.0.113.30,test/bait,ban"), (list) =>
          Unexpected.make({ message: `the probing visitor isn't banned: ${list}` }),
        ),
        eventually(),
      );
      const probing = yield* Effect.flip(throughConnector(visitor("203.0.113.30")));
      expect(probing.message).toContain("403");
      const bystander = yield* throughConnector(visitor("203.0.113.10"));
      expect(bystander).toContain("Host: app.example.test");

      // What each container may do on its guest, and the networks they share: a `true` one has no way out.
      const components = [
        ["traefik", online.traefik],
        ["crowdsec", online.crowdsec],
        ["cloudflared", online.cloudflared],
      ] as const;
      const confined = yield* Effect.forEach(
        components,
        ([role, name]) => Effect.map(confinementOf(guest)(name), (found) => [role, found] as const),
        { concurrency: 1 },
      );
      expect(Record.fromEntries(confined)).toEqual({
        traefik:
          "privileged=false readonly=false drop=[] [no-new-privileges] socket= ports=443/tcp 443/udp 80/tcp",
        crowdsec:
          "privileged=false readonly=false drop=[] [no-new-privileges] socket=read-only ports=",
        cloudflared: "privileged=false readonly=true drop=[ALL] [no-new-privileges] socket= ports=",
      });
      const networks = yield* Dev.inGuest(
        guest,
        "docker network inspect --format '{{.Internal}} {{range .Containers}}{{.Name}} {{end}}' $(docker network ls -q --filter type=custom)",
      );
      const own = Arr.filterMap(Str.split(networks, "\n"), (line) => {
        const [internal, ...names] = Str.split(Str.trim(line), " ");
        const roles = Arr.flatMap(components, ([role, name]) =>
          names.includes(name) ? [role] : [],
        );
        return roles.length === names.length
          ? Result.succeed(Arr.join([internal, ...roles], " "))
          : Result.failVoid;
      });
      expect(Arr.sort(own, Order.String)).toEqual([
        "false cloudflared",
        "false crowdsec",
        "false traefik",
        "true traefik cloudflared",
        "true traefik crowdsec",
      ]);

      yield* stack.destroy();
      const after = yield* leftovers(guest);
      expect(after).toEqual(before);

      // With Cloudflare's DNS for ACME, as in the lab: its token is a file, never in the container's environment.
      const withCloudflare = yield* stack.plan(
        Effect.gen(function* () {
          const context = yield* Docker.Context("engine", {
            docker: `host=ssh://root@${guest.address}`,
          });
          yield* Proxy.Traefik("traefik", {
            target: { host: guest.address, context },
            inventory: inventory(routes, backendCa, pebbleCa),
            acme: {
              server: "https://acme.invalid/directory",
              dns: { provider: "cloudflare", apiToken: Redacted.make("a-token") },
            },
            crowdsec: {
              network: "crowdsec",
              lapi: "crowdsec:8080",
              key: bouncerKey,
              decisionCacheSeconds: 60,
            },
          });
        }),
      );
      expect(withCloudflare.resources["traefik/container"]).toHaveProperty("props.environment", {
        CF_DNS_API_TOKEN_FILE: "/run/secrets/cloudflare-token",
      });
    }).pipe(
      // A failed run removes what it deployed too, while the guest is still there.
      Effect.onError(() => stack.destroy().pipe(Effect.ignore)),
    ),
);
