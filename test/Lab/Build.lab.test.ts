/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// The restore drill: the whole lab from nothing on Proxmox VE in QEMU (test/fixtures/ProxmoxVe.ts), in the plan's
// recovery order: the bootstrap run the owner starts live (`Lab.bootstrap`: the guests, restic and OpenBao alone,
// OpenBao's SSH CAs), then every other service. Data is seeded into OpenBao, Forgejo, the DNS cluster and Samba's share, and backed up;
// then the lab is lost (every stack removed, the guests destroyed; `tank` stays, with the restic repository and the
// share) and built again from nothing, OpenBao's snapshot put back as soon as it is up and the other services' data
// once they are. Providers on this computer reach the guests through the stage's forwards
// (test/fixtures/GuestReach.ts). Logs how long the build and the rebuild with its restore take and the stage's peak
// memory, which the phase 3 review weighs. Too big to run beside the rest of the suite: `bun run test` skips
// `*.lab.test.ts`; `bun run lab:check` runs it alone.
import { expect } from "bun:test";
import { DockerEnvironment } from "@alchemy.run/docker/Docker";
import * as Test from "@alchemy.run/test/Bun";
import * as PveApi from "@distilled.cloud/proxmox";
import * as Zones from "@distilled.cloud/technitium/zones";
import { adopt } from "alchemy/AdoptPolicy";
import { KeyPairProvider } from "alchemy/KeyPair";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Num from "effect/Number";
import * as Path from "effect/Path";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Backups from "../../src/Backups/Providers.ts";
import * as Restic from "../../src/Backups/Restic.ts";
import { webPort } from "../../src/Dns/Technitium.ts";
import { dataPath as forgejoData } from "../../src/Git/Forgejo.ts";
import {
  bootstrap,
  connect,
  CoreOutput,
  dnsCredentials,
  dnsLogin,
  type Logins,
  machineTrustPath,
  type Reach,
} from "../../src/Lab/index.ts";
import * as Owner from "../../src/lib/Owner.ts";
import * as Process from "../../src/lib/Process.ts";
import { CertificateAuthority } from "../../src/lib/Ssh/CertificateAuthority.ts";
import { quote, SshClient } from "../../src/lib/Ssh/SshClient.ts";
import * as Cloudflare from "../../src/providers/Cloudflare/index.ts";
import * as DockerSsh from "../../src/providers/Docker/index.ts";
import * as Forgejo from "../../src/providers/Forgejo/index.ts";
import * as Host from "../../src/providers/Host/index.ts";
import * as OpenBao from "../../src/providers/OpenBao/index.ts";
import * as PdmProvider from "../../src/providers/Pdm/index.ts";
import * as Proxmox from "../../src/providers/Proxmox/index.ts";
import * as TailscaleProvider from "../../src/providers/Tailscale/index.ts";
import * as TechnitiumClient from "../../src/providers/Technitium/Client.ts";
import * as Technitium from "../../src/providers/Technitium/index.ts";
import * as Secrets from "../../src/Secrets/index.ts";
import * as Acme from "../fixtures/Acme.ts";
import { eventually, smbclientImage } from "../fixtures/Docker.ts";
import * as GuestReach from "../fixtures/GuestReach.ts";
import * as Headscale from "../fixtures/Headscale.ts";
import { type Current, currentCa, currentSsh } from "../fixtures/Logins.ts";
import * as Check from "../fixtures/ProxmoxVe.ts";
import * as FixtureStack from "../fixtures/Stack.ts";
import * as Tls from "../fixtures/Tls.ts";
import * as Webhook from "../fixtures/Webhook.ts";
import * as Fake from "../providers/Cloudflare/Fake.ts";
import * as Lab from "./lab.ts";

const { zoltan, engi, nas } = Lab.guests;
/** The guest ports this computer calls: the providers' APIs, Traefik, Samba. */
const forwarded = [
  [zoltan.address, 8200],
  [zoltan.address, 3000],
  [zoltan.address, webPort],
  [engi.address, webPort],
  [zoltan.address, 443],
  [nas.address, 445],
] as const;

/** Fetch options that trust the run's CA (`ca`); the name is checked against the guest's (GuestReach). */
const trusting = (ca: string): BunFetchRequestInit => ({ tls: { ca } });

const secret = () => Redacted.make(`lab-${SecureRandom.uuidV4Unsafe()}`);

export class LabStepTimedOut extends Schema.TaggedError<
  LabStepTimedOut,
  { readonly brand: unique symbol }
>()("LabStepTimedOut", { step: Schema.String, within: Schema.String }) {
  override get message() {
    return `${this.step}: not done within ${this.within}`;
  }
}

/** Fails with `step`'s name if it runs longer than `duration`: a hung step stops the drill and says which. */
const within =
  (step: string, duration: `${number} ${"seconds" | "minute" | "minutes"}`) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration,
        orElse: () => LabStepTimedOut.make({ step, within: duration }),
      }),
    );
const resticPassword = secret();
const sambaPassword = secret();
const sealKey = Redacted.make(
  Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64"),
);

/** The logins of the providers and the checks: the bootstrap run's own CA first, OpenBao's once it has them. */
const current = Deferred.makeUnsafe<Current>();
const pve = Deferred.makeUnsafe<Check.CheckStage>();
const dockerConfig = Deferred.makeUnsafe<string>();
const reach = Deferred.makeUnsafe<GuestReach.Forwards>();
/** The CA of the services' certificates, OpenBao's, once it has it. */
const servicesCa = Ref.makeUnsafe("");
const cloudflare = Deferred.makeUnsafe<Cloudflare.Connection>();
/** OpenBao as the providers call it: the bootstrap run's connection, with a deploy token. */
const openbao = Ref.makeUnsafe<OpenBao.Connection | undefined>(undefined);

const ssh = current.pipe(Deferred.await, Effect.map(currentSsh), Layer.effect(SshClient));
const ca = current.pipe(Deferred.await, Effect.map(currentCa), Layer.effect(CertificateAuthority));
const environment = dockerConfig.pipe(
  Deferred.await,
  Effect.map((directory) => ({ DOCKER_CONFIG: directory })),
  Layer.effect(DockerEnvironment),
);
/** The stage's Proxmox VE API with its token, its certificate pinned. */
const pveApi = Layer.mergeAll(
  pve.pipe(
    Deferred.await,
    Effect.map((stage) =>
      Effect.succeed({
        endpoint: `${stage.url}/api2/json`,
        tokenId: Redacted.make(stage.tokenId),
        tokenSecret: stage.tokenSecret,
      }),
    ),
    Layer.effect(PveApi.Credentials),
  ),
  pve.pipe(
    Deferred.await,
    Effect.map(Check.requestInit),
    Layer.effect(FetchHttpClient.RequestInit),
  ),
);
/** Requests for a guest go to its forward. */
const guestFetch = reach.pipe(
  Deferred.await,
  Effect.map(GuestReach.guestFetch),
  Layer.effect(FetchHttpClient.Fetch),
);

/** The guests stack: the scratch stack of the test, its providers live. */
const { test, beforeAll } = Test.make({
  providers: Layer.mergeAll(
    Proxmox.providers().pipe(Layer.provide(pveApi)),
    Proxmox.sshProviders(),
    Host.providers(),
    DockerSsh.providers(),
  ).pipe(Layer.provide(ssh), Layer.provide(ca), Layer.provide(environment), Layer.orDie),
});

/** Stand-ins for what the lab reaches outside itself (Lab.labStandIns). */
const standInProviders = Layer.mergeAll(Host.providers(), DockerSsh.providers()).pipe(
  Layer.provide(ssh),
  Layer.provide(environment),
  Layer.orDie,
);

/** restic and OpenBao: nothing that calls a service. */
const coreProviders = Layer.mergeAll(
  Host.providers(),
  DockerSsh.providers(),
  Backups.providers(),
  KeyPairProvider(),
).pipe(Layer.provide(ssh), Layer.provide(environment), Layer.orDie);

/** Cloudflare's API, the fake on this computer; its layer brings its own HTTP client. */
const cloudflareProviders = Cloudflare.providers().pipe(
  Layer.provide(cloudflare.pipe(Deferred.await, Layer.succeed(Cloudflare.Credentials))),
);

const openBaoCredentials = openbao.pipe(
  Ref.get,
  Effect.flatMap(Effect.fromNullishOr),
  Effect.orDie,
  Layer.succeed(OpenBao.Credentials),
);
/** What calls OpenBao. */
const openBaoProviders = OpenBao.providers().pipe(Layer.provide(openBaoCredentials));

/** OpenBao's SSH CAs and the node's trust in them. */
const accessProviders = Layer.mergeAll(Host.providers(), openBaoProviders).pipe(
  Layer.provide(ssh),
  Layer.provideMerge(FetchHttpClient.layer),
  Layer.orDie,
);

/** Every other service, and what the stack keeps in OpenBao, Forgejo and Technitium. */
const servicesProviders = Layer.mergeAll(
  Host.providers(),
  DockerSsh.providers(),
  Backups.providers(),
  KeyPairProvider(),
  PdmProvider.providers(),
  Proxmox.providers().pipe(Layer.provide(pveApi)),
  openBaoProviders,
  Forgejo.providers(),
  TailscaleProvider.providers(),
  Technitium.providers().pipe(
    Layer.provide(dnsCredentials),
    Layer.provide(OpenBao.OpenBaoClient.layer),
    Layer.provide(openBaoCredentials),
  ),
).pipe(
  Layer.merge(cloudflareProviders),
  Layer.provide(ssh),
  Layer.provide(environment),
  // In the stack's services, not only the providers' construction: the OpenBao and Forgejo clients look `Fetch` up
  // when they send a request.
  Layer.provideMerge(guestFetch),
  Layer.orDie,
);

const fixture = beforeAll(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stage = yield* Check.stage("lab");
    const authority = yield* CertificateAuthority.makeLocal;
    yield* stage.trust(authority);
    const reachable: Reach = {
      machines: { [stage.node]: { address: stage.address, hostKey: stage.hostKey } },
      guests: Lab.guestNames,
      jump: stage.node,
    };
    // Only for the fixture's own work on the node: each build's bootstrap run brings its own.
    const own = yield* connect(reachable, authority);
    const logins = yield* Ref.make<Pick<Logins, "ca" | "ssh">>({ ca: authority, ssh: own });
    const client = currentSsh(logins);
    // Named for this process, so a run after a killed one removes it (`Owner.sweep`): it holds keys and a password.
    const directory = yield* fs.makeTempDirectoryScoped({
      prefix: yield* Owner.prefix("iae-lab-test"),
    });
    const config = path.join(directory, "docker");
    yield* fs.makeDirectory(config);

    // `tank`'s datasets, directories on the node here: the bind mount's source must exist before nas starts.
    yield* client.run(stage.node, "mkdir -p /tank/backups /tank/files");
    // The webhook alerts go to, on the node, and smartd let run in a VM: the node outlives both builds.
    yield* Webhook.start((script) => client.run(stage.node, script));
    yield* client.run(stage.node, Webhook.smartdInStage);

    // Headscale stands in for a server outside the lab: its certificate is from a CA of the run.
    const tls = path.join(directory, "tls");
    yield* fs.makeDirectory(tls);
    const caPem = yield* Tls.makeCa(tls);
    const headscale = yield* Tls.certificate({
      directory: tls,
      name: "headscale",
      addresses: [zoltan.address],
    });
    const table = yield* GuestReach.forwards({ stage, ports: forwarded });
    const pebbleCa = yield* Acme.pebbleCa;
    // Cloudflare's API, a fake on this computer: the providers call it from here.
    const fake = yield* Fake.serve([Lab.domains.public]);
    yield* Deferred.succeed(cloudflare, {
      accountId: fake.accountId,
      apiToken: Redacted.make("fake-token"),
      apiBaseUrl: fake.apiBaseUrl,
    });
    const pdmRootPasswordHash = yield* Process.run("openssl", ["passwd", "-6", "-stdin"], {
      stdin: Redacted.value(secret()),
    }).pipe(Effect.map((hash) => Redacted.make(Str.trim(hash))));

    yield* Deferred.succeed(dockerConfig, config);
    yield* Deferred.succeed(pve, stage);
    yield* Deferred.succeed(current, logins);
    yield* Deferred.succeed(reach, table);
    // In memory: everything they make is in the stage, which a run after a killed one makes again.
    const core = yield* FixtureStack.make("lab-core", coreProviders, { durable: false });
    const access = yield* FixtureStack.make("lab-access", accessProviders, { durable: false });
    const standIns = yield* FixtureStack.make("lab-stand-ins", standInProviders, {
      durable: false,
    });
    const services = yield* FixtureStack.make("lab-services", servicesProviders, {
      durable: false,
    });
    const smbclient = yield* smbclientImage;
    const http = yield* HttpClient.HttpClient;
    const smbAuth = path.join(directory, "smb-auth");
    yield* fs.writeFileString(
      smbAuth,
      `username = wojtek\npassword = ${Redacted.value(sambaPassword)}\n`,
      { mode: 0o600 },
    );
    return {
      stage,
      reachable,
      logins,
      client,
      table,
      directory,
      smbclient,
      smbAuth,
      core,
      access,
      standIns,
      services,
      http,
      headscale,
      caPem,
      pebbleCa,
      pdmRootPasswordHash,
    };
    // A first run builds the check stage's image too.
  }).pipe(within("bringing the stage and its fixtures up", "55 minutes")),
  { timeout: 60 * 60_000 },
);

type Fixture = Effect.Success<typeof fixture>;

/** What restic's and OpenBao's stack returned. */
type Deployed = CoreOutput & {
  readonly jobs: { readonly openbao: unknown; readonly state: unknown };
};

/** OpenBao's API from this computer, through its forward. */
const baoWith = (f: Fixture, token: Redacted.Redacted) =>
  OpenBao.OpenBaoClient.make.pipe(
    Effect.provideService(
      OpenBao.Credentials,
      Effect.succeed({ address: `http://${f.table[`${zoltan.address}:8200`]}`, token }),
    ),
    Effect.provideService(HttpClient.HttpClient, f.http),
  );

/** The stage container's peak memory so far, in MiB: the VM and everything in it. */
const peakMemory = (f: Fixture) =>
  Process.run("docker", ["exec", f.stage.container, "cat", "/sys/fs/cgroup/memory.peak"]).pipe(
    Effect.map((bytes) => Math.round(Number(Str.trim(bytes)) / 1024 / 1024)),
  );

const seconds = (from: number, to: number) => Math.round((to - from) / 1000);

/**
 * What the node and its guests looked like when a step failed: the node's load, iowait and running tasks, its ARP
 * table, each guest's MAC, address, SSH listener and containers, and the DNS servers' own logs (a node has refused to
 * leave the cluster because it lacked the primary's TLSA record, 2026-12-22). Logged, never failing, a minute at most.
 */
const diagnose = (f: Fixture) =>
  f.client
    .exec(
      f.stage.node,
      `timeout 50 sh -c '
echo "== load"; cat /proc/loadavg; vmstat 1 3
echo "== active tasks"; head -n 20 /var/log/pve/tasks/active
echo "== neighbours"; ip neigh show dev vmbr0
for id in $(pct list | tail -n +2 | grep -w running | cut -d" " -f1); do
  echo "== guest $id"
  timeout 8 pct exec $id -- sh -c "ip -o link show eth0; ip -o -4 addr show eth0; (netstat -ltn || ss -ltn) 2>/dev/null | grep :22; ! command -v docker >/dev/null || timeout 5 docker ps -a --format \\"{{.Names}} {{.Status}}\\""
  timeout 8 pct exec $id -- sh -c "docker exec technitium sh -c \\"tail -n 80 /var/log/technitium/dns/*.log\\" 2>/dev/null"
done'`,
    )
    .pipe(
      Effect.flatMap((output) =>
        Effect.logWarning(
          `the node and its guests when the drill failed:\n${output.stdout}${output.stderr}`,
        ),
      ),
      Effect.timeout("1 minute"),
      Effect.ignore,
    );

/** What is seeded before the backups, and looked for once the lab is built again and restored. */
const seeded = {
  secret: `seeded-${SecureRandom.uuidV4Unsafe()}`,
  repository: "seeded",
  record: { name: `seeded.${Lab.domains.lan}`, address: "10.0.2.99" },
  file: {
    name: "seeded.txt",
    node: "/tank/files/wojtek/seeded.txt",
    content: `seeded-${SecureRandom.uuidV4Unsafe()}`,
  },
} as const;

/** Where this computer reaches a guest's port: its forward's address and port. */
const forwardOf = (f: Fixture, address: string, port: number) => {
  const [host, to = ""] = Str.split(f.table[`${address}:${port}`] ?? "", ":");
  return { host, port: to };
};

/**
 * `https://<name><path>` through zoltan's Traefik, over its certificate from Pebble, trusting Pebble's root alone
 * (made anew at each start, read through Traefik's container, the only client on Pebble's network): what it answers.
 */
const throughTraefik = (
  f: Fixture,
  hosts: Lab.Hosts,
  traefik: string,
  name: string,
  path: string,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* f.client
      .run(
        hosts.zoltan.host,
        `docker exec ${traefik} wget -q -O - --no-check-certificate https://pebble:15000/roots/0`,
      )
      .pipe(eventually({ within: "2 minutes" }));
    const rootFile = `${f.directory}/pebble-root.pem`;
    yield* fs.writeFileString(rootFile, `${root}\n`);
    const to = forwardOf(f, zoltan.address, 443);
    return yield* Process.run("curl", [
      "--silent",
      "--show-error",
      "--fail",
      "--max-time",
      "5",
      "--cacert",
      rootFile,
      "--resolve",
      `${name}:${to.port}:${to.host}`,
      `https://${name}:${to.port}${path}`,
    ]).pipe(eventually({ within: "3 minutes" }));
  });

/** Runs `command` in smbclient against Samba's share on nas, as its user, through the forward of its port. */
const smb = (f: Fixture, command: string) => {
  const to = forwardOf(f, nas.address, 445);
  return Process.run("docker", [
    "run",
    "--rm",
    "--network",
    "host",
    "--dns-search",
    ".",
    "--volume",
    `${f.smbAuth}:/run/smb-auth:ro`,
    f.smbclient,
    "smbclient",
    `//${to.host}/files`,
    "--port",
    to.port,
    // In a file, so the password is in no command line or error.
    "--authentication-file",
    "/run/smb-auth",
    "--max-protocol",
    "SMB3",
    "--command",
    command,
  ]);
};

/** A guest's HTTP API from this computer: through its forward, its certificate checked against OpenBao's CA. */
const onGuestApi =
  (f: Fixture) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Ref.get(servicesCa).pipe(
      Effect.flatMap((from) =>
        Effect.provideService(effect, FetchHttpClient.RequestInit, trusting(from)),
      ),
      Effect.provideService(HttpClient.HttpClient, f.http),
      Effect.provideService(FetchHttpClient.Fetch, GuestReach.guestFetch(f.table)),
    );

const forgejoApi = `https://${zoltan.address}:3000/api/v1`;

const ForgejoSecrets = Schema.Struct({ data: Schema.Struct({ adminPassword: Schema.String }) });

/** A call to Forgejo's API as its administrator, whose password OpenBao keeps; fails unless it answers 2xx. */
const asForgejoAdmin = (
  f: Fixture,
  root: Redacted.Redacted,
  request: HttpClientRequest.HttpClientRequest,
) =>
  Effect.gen(function* () {
    const bao = yield* baoWith(f, root);
    const secrets = yield* bao
      .read("kv/data/services/forgejo", "reading Forgejo's secrets", ForgejoSecrets)
      .pipe(Effect.flatMap(Effect.fromNullishOr));
    const password = Redacted.make(secrets.data.adminPassword);
    return yield* f.http
      .execute(request.pipe(HttpClientRequest.basicAuth(Lab.repository.owner, password)))
      .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk), onGuestApi(f));
  });

/** Calls on the DNS cluster's primary (`url`), logged in as its administrator. */
const onPrimary = <A>(
  f: Fixture,
  root: Redacted.Redacted,
  url: string,
  call: (api: TechnitiumClient.Session) => Effect.Effect<A, TechnitiumClient.NodeError>,
) =>
  baoWith(f, root).pipe(
    Effect.flatMap((bao) =>
      Effect.scoped(TechnitiumClient.session(url).pipe(Effect.flatMap(call))).pipe(
        Effect.provideService(Technitium.Credentials, dnsLogin(bao)),
        onGuestApi(f),
      ),
    ),
  );

/** Puts the run's CA into a guest's trust: interloper reaches Headscale over a certificate from it. */
const trustRunCa = (pem: string) =>
  `printf '%s' ${Buffer.from(pem).toString("base64")} | base64 -d > /usr/local/share/ca-certificates/run-ca.crt && update-ca-certificates`;

/** Runs a backup job now, as crond would at night, and checks it left a snapshot. */
const backUp = (f: Fixture, declared: unknown) =>
  Effect.gen(function* () {
    const job = yield* Lab.jobOf(declared);
    yield* f.client.run(job.host, Restic.jobScriptPath(job.name));
    const taken = yield* Restic.snapshots(job).pipe(Effect.provideService(SshClient, f.client));
    expect(taken.length).toBeGreaterThan(0);
  });

/** Shell that sets `source` to the directory of the data volume mounted at `path` in `container`. */
const volumeSource = (options: { readonly container: string; readonly path: string }) =>
  `source=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "${options.path}"}}{{.Source}}{{end}}{{end}}' ${options.container})
[ -n "$source" ] || { echo "no ${options.path} volume in ${options.container}" >&2; exit 1; }`;

/**
 * Puts a job's latest snapshot into the data volume mounted at `path` in `container`: restored and verified next to
 * it (`Restic.restore`), then, with the container stopped, the volume emptied and `unpack` run (`"$source"` is the
 * volume's directory, `restored` the restored copy), and the container started again.
 */
const restoreVolume = (
  f: Fixture,
  options: {
    readonly job: unknown;
    readonly container: string;
    readonly path: string;
    readonly unpack: (restored: string) => string;
  },
) =>
  Effect.gen(function* () {
    const job = yield* Lab.jobOf(options.job);
    const restored = `/var/tmp/restore-${job.name}`;
    yield* Restic.restore(job, { snapshot: "latest", into: restored }).pipe(
      Effect.provideService(SshClient, f.client),
    );
    yield* f.client.run(
      job.host,
      `set -e
${volumeSource(options)}
docker stop ${options.container} >/dev/null
find "$source" -mindepth 1 -delete
${options.unpack(restored)}
docker start ${options.container} >/dev/null
rm -rf ${restored}`,
    );
  });

/** Empties the data volume mounted at `path` in `container` on `host`, and starts the container again. */
const emptyVolume = (
  f: Fixture,
  options: { readonly host: string; readonly container: string; readonly path: string },
) =>
  f.client.run(
    options.host,
    `set -e
${volumeSource(options)}
docker stop ${options.container} >/dev/null
find "$source" -mindepth 1 -delete
docker start ${options.container} >/dev/null`,
  );

const Discovery = Schema.Struct({ issuer: Schema.String });

/** Every service answers. */
const answers = (
  f: Fixture,
  hosts: Lab.Hosts,
  services: { readonly traefik: string; readonly forgejoIssuer: string },
) =>
  Effect.gen(function* () {
    const { traefik, forgejoIssuer: issuer } = services;
    // Every guest answers over SSH.
    for (const [name, host] of Record.toEntries(hosts)) {
      const answer = yield* f.client.run(host.host, "hostname");
      expect(Str.trim(answer)).toBe(name);
    }
    // OpenBao is open.
    const health = yield* f.client
      .run(hosts.zoltan.host, "wget -qO- http://127.0.0.1:8200/v1/sys/health")
      .pipe(eventually({ within: "2 minutes" }));
    expect(health).toContain('"sealed":false');
    // Both DNS servers answer for the lab's zone.
    for (const address of [zoltan.address, engi.address]) {
      const answer = yield* f.client
        .run(hosts.nas.host, `nslookup -type=soa ${Lab.domains.lan} ${address}`)
        .pipe(eventually({ within: "2 minutes" }));
      expect(answer).toContain(Lab.domains.lan);
      // A route's name, from the inventory: at zoltan's Traefik.
      const route = yield* f.client
        .run(hosts.nas.host, `nslookup bao.${Lab.domains.lan} ${address}`)
        .pipe(eventually({ within: "2 minutes" }));
      expect(route).toContain(zoltan.address);
    }
    // Forgejo answers its health check, through its forward, over its certificate.
    const forgejoHealth = yield* f.http.get(`https://${zoltan.address}:3000/api/healthz`).pipe(
      Effect.flatMap((response) => response.text),
      onGuestApi(f),
      eventually({ within: "2 minutes" }),
    );
    expect(forgejoHealth).toContain("pass");
    // Traefik routes to OpenBao, over Pebble's certificate.
    const routed = yield* throughTraefik(
      f,
      hosts,
      traefik,
      `bao.${Lab.domains.lan}`,
      "/v1/sys/health",
    );
    expect(routed).toContain('"sealed":false');
    // Forgejo behind it, whose job tokens name the address OpenBao expects them from.
    const discovery = yield* throughTraefik(
      f,
      hosts,
      traefik,
      `git.${Lab.domains.lan}`,
      "/api/actions/.well-known/openid-configuration",
    ).pipe(Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Discovery))));
    expect(discovery.issuer).toBe(issuer);
    // A public app on mantis, through zoltan's Traefik and mantis's proxy (over HTTPS, its CA pinned).
    const app = `${Lab.shop.name}.${Lab.domains.public}`;
    const shop = yield* throughTraefik(f, hosts, traefik, app, "/");
    expect(shop).toContain(`Host: ${app}`);
    // Samba serves its share.
    yield* smb(f, "ls").pipe(eventually({ within: "2 minutes" }));
    // PDM's web UI, through zoltan's Traefik, which trusts only the lab's CA for it.
    const pdm = yield* throughTraefik(f, hosts, traefik, `pdm.${Lab.domains.lan}`, "/");
    expect(pdm).toContain("Proxmox Datacenter Manager");
    // A failed backup reaches the webhook, from each guest that backs up.
    for (const { host } of [hosts.zoltan, hosts.engi]) {
      const failed = `a drill's failed backup on ${host} ${SecureRandom.uuidV4Unsafe()}`;
      yield* f.client.run(host, `/etc/infra-backup/alert ${quote(failed)}`);
      const posted = yield* f.client.run(f.stage.node, `cat ${Webhook.hooks}`);
      expect(posted).toContain(failed);
    }
    // interloper is on the tailnet.
    const tailnet = yield* f.client
      .run(hosts.interloper.host, "tailscale status --json")
      .pipe(eventually({ within: "2 minutes" }));
    expect(tailnet).toContain('"BackendState": "Running"');
  });

const Seeded = Schema.Struct({ data: Schema.Struct({ value: Schema.String }) });

/** The seeded record, as the DNS server at `address` answers it to nas. */
const recordAt = (f: Fixture, hosts: Lab.Hosts, address: string) =>
  f.client.run(hosts.nas.host, `nslookup ${seeded.record.name} ${address}`).pipe(
    Effect.filterOrFail((answer) => Str.includes(seeded.record.address)(answer)),
    eventually({ within: "2 minutes" }),
  );

/** Data in each stateful service: a secret, a repository with a commit, a DNS record, a file in Samba's share. */
const seed = (f: Fixture, root: Redacted.Redacted, primary: string) =>
  Effect.gen(function* () {
    const bao = yield* baoWith(f, root);
    yield* bao.write("kv/data/drill/seeded", "seeding a secret", {
      data: { value: seeded.secret },
    });
    yield* asForgejoAdmin(
      f,
      root,
      HttpClientRequest.post(`${forgejoApi}/user/repos`).pipe(
        HttpClientRequest.bodyJsonUnsafe({ name: seeded.repository, auto_init: true }),
      ),
    );
    yield* onPrimary(f, root, primary, (api) =>
      api.call(
        `adding ${seeded.record.name} A`,
        Zones.addRecord({
          zone: Lab.domains.lan,
          domain: seeded.record.name,
          type: "A",
          ttl: 300,
          ipAddress: seeded.record.address,
        }),
      ),
    );
    yield* f.client.run(
      f.stage.node,
      `cat > ${seeded.file.node} && chmod 0644 ${seeded.file.node}`,
      {
        stdin: `${seeded.file.content}\n`,
      },
    );
  });

/** The seeded data is back: read through the services, not from their disks. */
const seededBack = (f: Fixture, hosts: Lab.Hosts, root: Redacted.Redacted) =>
  Effect.gen(function* () {
    const bao = yield* baoWith(f, root);
    const back = yield* bao.read("kv/data/drill/seeded", "reading the seeded secret", Seeded);
    expect(back?.data.value).toBe(seeded.secret);
    // The repository and its first commit: the database and the repositories on disk.
    yield* asForgejoAdmin(
      f,
      root,
      HttpClientRequest.get(
        `${forgejoApi}/repos/${Lab.repository.owner}/${seeded.repository}/contents/README.md`,
      ),
    );
    for (const address of [zoltan.address, engi.address]) yield* recordAt(f, hosts, address);
    // The file on tank, through Samba's share.
    const file = yield* smb(f, `get ${seeded.file.name} /dev/stdout`);
    expect(file).toContain(seeded.file.content);
  });

test.provider(
  "the lab builds from nothing, is backed up and lost, builds again from nothing with its data restored, and answers",
  (stack) =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* Effect.gen(function* () {
        const { hosts } = Lab;

        /**
         * One build from nothing: the bootstrap run, as `stacks/bootstrap.ts` starts it live, then every other
         * service. `restoring`, after the lab was lost: the build deploys with adoption, as tank's repository and
         * share folders are there and, once its snapshot is back, everything OpenBao held; OpenBao's snapshot goes back
         * as soon as it is up, before anything reads a secret, and the other services' data once they run. `root` is
         * the first build's root token, which the snapshot brings back.
         */
        const build = (restoring: { readonly root: Redacted.Redacted } | undefined) =>
          Effect.gen(function* () {
            const takeOver = adopt(restoring !== undefined);
            const started = yield* Clock.currentTimeMillis;
            const coreOutput = yield* Deferred.make<Deployed>();
            const accessOutput = yield* Deferred.make<Lab.ServicesProps["access"]>();
            const guestsDone = yield* Ref.make(started);
            const asked = yield* Ref.make(0);

            const server = { host: hosts.zoltan.host, name: "openbao" };
            const run = yield* bootstrap<unknown, never>({
              reach: f.reachable,
              openbao: server,
              trust: (_script, authority) =>
                Ref.update(asked, Num.increment).pipe(
                  Effect.andThen(f.stage.trust(authority)),
                  Effect.asVoid,
                ),
              guests: (logins) =>
                Ref.set(f.logins, logins).pipe(
                  Effect.andThen(stack.deploy(Lab.labGuests(f.stage))),
                  within("deploying the guests", "6 minutes"),
                  Effect.andThen(Clock.currentTimeMillis),
                  Effect.flatMap((now) =>
                    Ref.update(guestsDone, (first) => (first === started ? now : first)),
                  ),
                ),
              core: () =>
                f.core
                  .deploy(Lab.labCore({ stage: f.stage, resticPassword, sealKey }).pipe(takeOver))
                  .pipe(
                    Effect.flatMap((made) =>
                      Schema.decodeEffect(CoreOutput)(made).pipe(
                        Effect.flatMap((output) =>
                          Deferred.succeed(coreOutput, { ...output, jobs: made.jobs }),
                        ),
                      ),
                    ),
                    Effect.asVoid,
                    within("deploying restic and OpenBao", "4 minutes"),
                  ),
              open: (logins) =>
                Effect.gen(function* () {
                  if (restoring === undefined) return (yield* Secrets.initialize(server)).rootToken;
                  const made = yield* Deferred.await(coreOutput);
                  const job = yield* Lab.jobOf(made.jobs.openbao);
                  yield* Secrets.openFromBackup({ server, job, rootToken: restoring.root });
                  return restoring.root;
                }).pipe(
                  Effect.provideService(SshClient, logins.ssh),
                  within("opening OpenBao", "5 minutes"),
                ),
              access: (_logins, connection) =>
                Effect.gen(function* () {
                  yield* Ref.set(openbao, connection);
                  const made = yield* Deferred.await(coreOutput);
                  const access = yield* f.access.deploy(
                    Lab.labAccess({ stage: f.stage, core: made }),
                  );
                  yield* Ref.set(servicesCa, access.certificates.ca);
                  yield* Deferred.succeed(accessOutput, access);
                }).pipe(within("deploying OpenBao's SSH CAs", "3 minutes")),
            });
            // Asked for its trust once, and left with OpenBao's CA alone.
            const times = yield* Ref.get(asked);
            expect(times).toBe(1);
            const trusted = yield* f.client.run(f.stage.node, `cat ${machineTrustPath}`);
            expect(trusted).toContain(run.ca.userCaPublicKey);
            const core = yield* Deferred.await(coreOutput);
            const access = yield* Deferred.await(accessOutput);
            const guestsUp = yield* Ref.get(guestsDone);
            const coreDone = yield* Clock.currentTimeMillis;

            // Stand-ins: Headscale, with a key for interloper and the run's CA in interloper's trust.
            yield* f.standIns
              .deploy(Lab.labStandIns({ tls: f.headscale }))
              .pipe(within("deploying the stand-ins", "3 minutes"));
            const authKey = yield* Headscale.authKey({
              run: (script) => f.client.run(hosts.zoltan.host, script),
              tag: Lab.tailnet.tag,
            }).pipe(within("making Headscale's auth key", "1 minute"));
            yield* f.client
              .run(hosts.interloper.host, trustRunCa(f.caPem))
              .pipe(within("trusting the run's CA on interloper", "1 minute"));

            // Every other service.
            const servicesProps: Lab.ServicesProps = {
              stage: f.stage,
              core,
              access,
              sambaPassword,
              pdmRootPasswordHash: f.pdmRootPasswordHash,
              pebbleCa: f.pebbleCa,
              tailscale: { authKey, loginServer: `https://${zoltan.address}:${Lab.headscalePort}` },
              discordWebhook: Redacted.make(Webhook.webhookAt(f.stage.nodeAddress)),
            };
            const services = yield* f.services
              .deploy(Lab.labServices(servicesProps).pipe(takeOver))
              .pipe(within("deploying the services", "10 minutes"));
            if (restoring !== undefined) {
              yield* restoreVolume(f, {
                job: services.jobs.forgejo,
                container: "forgejo",
                path: forgejoData,
                unpack: (restored) => `tar -C "$source" -xpf ${restored}/forgejo.tar`,
              }).pipe(within("restoring Forgejo's data", "3 minutes"));
              // Of the DNS servers only the cluster's primary. engi joins it from nothing at the next deploy: two copies
              // restored side by side can differ and never notice (docs/decisions.md).
              yield* restoreVolume(f, {
                job: services.jobs.dnsZoltan,
                container: "technitium",
                path: "/etc/dns",
                unpack: (restored) => `cp -a ${restored}/. "$source"/`,
              }).pipe(within("restoring the DNS primary's data", "3 minutes"));
              yield* emptyVolume(f, {
                host: hosts.engi.host,
                container: "technitium",
                path: "/etc/dns",
              }).pipe(within("emptying engi's DNS data", "1 minute"));
              // Again, now that Forgejo and the DNS primary hold their data from before: what the stack keeps in them
              // (the runners' registrations, the cluster, the zone) is checked against it and made again where missing.
              yield* f.services
                .deploy(Lab.labServices(servicesProps).pipe(takeOver))
                .pipe(within("deploying the services again", "6 minutes"));
            }
            const built = yield* Clock.currentTimeMillis;
            yield* Effect.logInfo(
              `${restoring === undefined ? "lab built from nothing" : "lab built again from nothing and restored"} in ${seconds(started, built)} s (guests ${seconds(started, guestsUp)} s, the rest of the bootstrap run ${seconds(guestsUp, coreDone)} s, services ${seconds(coreDone, built)} s)`,
            );
            /** What the nightly check finds: the state against the lab, then the code. */
            const differs = Effect.all(
              [
                FixtureStack.drifted(stack),
                f.core.drifted,
                f.access.drifted,
                f.services.drifted,
                stack.plan(Lab.labGuests(f.stage)).pipe(Effect.map(FixtureStack.changes)),
                f.core.changes(Lab.labCore({ stage: f.stage, resticPassword, sealKey })),
                f.access.changes(Lab.labAccess({ stage: f.stage, core })),
                f.services.changes(Lab.labServices(servicesProps)),
              ],
              { concurrency: 1 },
            ).pipe(Effect.map(Arr.flatten), within("checking for drift", "3 minutes"));
            return { core, services, differs, root: run.rootToken, took: seconds(started, built) };
          });

        /** The lab is lost: every stack removed and the guests destroyed. `tank` stays, as the node's pool would. */
        const lose = Effect.gen(function* () {
          // Services first, while the guests they run on are still there; then the stand-ins, OpenBao's CAs, restic
          // and OpenBao; then the guests.
          yield* f.services.deploy(Effect.succeed({}));
          yield* f.standIns.deploy(Effect.succeed({}));
          yield* f.access.deploy(Effect.succeed({}));
          yield* f.core.deploy(Effect.succeed({}));
          yield* stack.destroy();
          const left = yield* f.client.exec(f.stage.node, "pct list | tail -n +2 | wc -l");
          expect(Str.trim(left.stdout)).toBe("0");
        }).pipe(within("removing the lab", "6 minutes"));

        const first = yield* build(undefined);
        yield* answers(f, hosts, first.services).pipe(
          within("the built lab answering", "8 minutes"),
        );

        // The nightly check (stacks/drift.ts): nothing has changed since the build, and a change by hand shows.
        const untouched = yield* first.differs;
        expect(untouched).toEqual([]);
        yield* f.client.run(hosts.zoltan.host, "echo '# by hand' >> /etc/conf.d/postgresql");
        const touched = yield* first.differs;
        expect(touched).toEqual([
          "state/settings (Host.File): drifted",
          "state/settings (Host.File): update",
          // PostgreSQL restarts with the file, and what runs in it comes after.
          "state/service (Host.Service): update",
          "state/database (Host.Command): update",
        ]);

        // Data in every stateful service, then each backup job run once, engi's after the record reached it.
        yield* seed(f, first.root, first.services.primary).pipe(within("seeding", "3 minutes"));
        yield* recordAt(f, hosts, engi.address).pipe(
          within("the record reaching engi", "3 minutes"),
        );
        const jobs = [
          first.core.jobs.openbao,
          first.core.jobs.state,
          first.services.jobs.forgejo,
          first.services.jobs.dnsZoltan,
          first.services.jobs.dnsEngi,
        ];
        for (const job of jobs) yield* backUp(f, job).pipe(within("a backup job", "3 minutes"));

        yield* lose;
        // What outlives the lab: restic's repository and Samba's share, on tank.
        yield* f.client
          .run(
            f.stage.node,
            `[ -f /tank/backups/restic/repository/config ] && [ -f ${seeded.file.node} ]`,
          )
          .pipe(within("checking what outlives the lab", "1 minute"));

        const second = yield* build({ root: first.root });
        yield* answers(f, hosts, second.services).pipe(
          within("the restored lab answering", "8 minutes"),
        );
        yield* seededBack(f, hosts, first.root).pipe(
          within("the seeded data coming back", "3 minutes"),
        );
        const peak = yield* peakMemory(f).pipe(
          within("reading the stage's peak memory", "30 seconds"),
        );
        yield* Effect.logInfo(
          `restore drill: built from nothing in ${first.took} s; built again from nothing and restored in ${second.took} s; stage peak memory ${peak} MiB`,
        );

        yield* lose;
      }).pipe(Effect.tapError(() => diagnose(f)));
    }),
  { timeout: 75 * 60_000 },
);
