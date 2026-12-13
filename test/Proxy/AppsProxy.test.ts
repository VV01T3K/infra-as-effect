/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// The apps' proxy in a dev guest (mantis), an app on its network with the Platform's route labels, and a second
// guest as the front proxy (zoltan): only that guest's forwarded headers are kept, also after its settings drift. Nothing reaches the lab.
import { expect } from "bun:test";
import * as Docker from "@alchemy.run/docker";
import { DockerEnvironment } from "@alchemy.run/docker/Docker";
import * as Test from "@alchemy.run/test/Bun";
import * as Output from "alchemy/Output";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Process from "../../src/lib/Process.ts";
import { CertificateAuthority } from "../../src/lib/Ssh/CertificateAuthority.ts";
import { makeIdentity, type Options, SshClient } from "../../src/lib/Ssh/SshClient.ts";
import { type Outputs, routeLabels } from "../../src/Platform/Contract.ts";
import * as DockerSsh from "../../src/providers/Docker/index.ts";
import * as Host from "../../src/providers/Host/index.ts";
import * as Proxy from "../../src/Proxy/index.ts";
import { type PinnedImage, pinnedImage, type Target } from "../../src/Target.ts";
import * as Dev from "../fixtures/DevGuests.ts";
import { eventually } from "../fixtures/Docker.ts";
import * as Tls from "../fixtures/Tls.ts";

const whoami: PinnedImage = {
  name: "docker.io/traefik/whoami",
  tag: "v1.12.0@sha256:c4717a8d1f0134a7444e24f881160e033991f23027c6c5a9a3f8fd22e70d1d44",
};

/** The proxy's name, as the front proxy asks for it. */
const serverName = "mantis.lab.example.test";
const domain = "example.test";
/** An address the visitor claims to come from. */
const claimed = "203.0.113.7";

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
    const stage = yield* Dev.make({ name: "apps-proxy", guests: 2 }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );
    const front = yield* Effect.fromOption(Arr.get(stage.guests, 0));
    const mantis = yield* Effect.fromOption(Arr.get(stage.guests, 1));
    const identity = yield* makeIdentity({ principals: ["root"], validity: "1 hour" }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );
    yield* Deferred.succeed(login, { identity, knownHosts: stage.knownHosts, user: "root" });
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "iae-apps-proxy-test-" });
    const config = path.join(directory, "docker");
    yield* fs.makeDirectory(config);
    yield* Deferred.succeed(dockerConfig, config);
    const tls = path.join(directory, "tls");
    yield* fs.makeDirectory(tls);
    yield* Tls.makeCa(tls);
    const certificate = yield* Tls.certificate({
      directory: tls,
      name: serverName,
      addresses: [mantis.address],
    });
    // Another certificate, for its key only.
    const other = yield* Tls.certificate({
      directory: tls,
      name: "other",
      addresses: [mantis.address],
    });
    return { front, mantis, certificate, otherKey: other.key, caFile: path.join(tls, "ca.pem") };
  }),
  { timeout: 300_000 },
);

/** The Platform's outputs the app's labels come from: only the network and the router settings matter here. */
const platform = (network: string, router: Readonly<Record<string, string>>): Outputs => ({
  docker: "host=ssh://root@mantis",
  network,
  domain,
  scheme: "https",
  router,
  secrets: { address: "https://bao.lab.example.test:8200", path: "kv/data/apps" },
});

const lab = (front: Dev.Guest, mantis: Dev.Guest, certificate: Tls.Certificate) =>
  Effect.gen(function* () {
    const engine = yield* Docker.Context("engine", { docker: `host=ssh://root@${mantis.address}` });
    const target: Target = { host: mantis.address, context: engine };
    const proxy = yield* Proxy.AppsProxy("apps-proxy", {
      target,
      tls: certificate,
      front: front.address,
    });
    // Enabled, on the proxy's network, but its labels name another network: not the proxy's to route.
    yield* Docker.Container("stray", {
      context: engine,
      image: yield* pinnedImage("stray-image", whoami, target),
      networks: [{ name: proxy.network }],
      labels: routeLabels(platform("elsewhere", proxy.router), "stray", 80),
      dnsSearch: ["."],
      start: true,
    });
    yield* Docker.Container("shop", {
      context: engine,
      image: yield* pinnedImage("whoami-image", whoami, target),
      networks: [{ name: proxy.network }],
      labels: proxy.network.pipe(
        Output.map((network) => routeLabels(platform(network, proxy.router), "shop", 80)),
      ),
      dnsSearch: ["."],
      start: true,
    });
    return { proxy: proxy.container.name };
  }).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "destroy"));

const inGuest = (guest: Dev.Guest, script: string) =>
  Process.run("docker", ["exec", guest.name, "sh", "-c", script]).pipe(Effect.map(Str.trim));

class Unexpected extends Schema.TaggedError<Unexpected, { readonly brand: unique symbol }>()(
  "Unexpected",
  { message: Schema.String },
) {}

/** whoami's answer to `shop.<domain>` from this computer, trusting only the run's CA for the proxy's name. */
const fromHere = (mantis: Dev.Guest, caFile: string) =>
  Process.run("curl", [
    "--silent",
    "--show-error",
    "--fail",
    "--max-time",
    "5",
    "--cacert",
    caFile,
    "--resolve",
    `${serverName}:443:${mantis.address}`,
    "--header",
    `Host: shop.${domain}`,
    "--header",
    `X-Forwarded-For: ${claimed}`,
    `https://${serverName}/`,
  ]);

/** The same from the front proxy's guest (busybox's wget: the certificate is not what this checks). */
const fromFront = (front: Dev.Guest, mantis: Dev.Guest) =>
  inGuest(
    front,
    `wget -q -O - --no-check-certificate --header 'Host: shop.${domain}' --header 'X-Forwarded-For: ${claimed}' https://${mantis.address}/`,
  );

/** The HTTP status the proxy answers `<name>.<domain>` with. */
const status = (mantis: Dev.Guest, caFile: string, name: string) =>
  Process.run("curl", [
    "--silent",
    "--max-time",
    "5",
    "--cacert",
    caFile,
    "--resolve",
    `${serverName}:443:${mantis.address}`,
    "--header",
    `Host: ${name}.${domain}`,
    "--write-out",
    "%{http_code}",
    "--output",
    "/dev/null",
    `https://${serverName}/`,
  ]);

/** whoami's `X-Forwarded-For` line. */
const forwardedFor = (answer: string) =>
  Effect.fromOption(
    Arr.findFirst(Str.split(answer, "\n"), Str.startsWith("X-Forwarded-For:")),
  ).pipe(Effect.mapError(() => Unexpected.make({ message: `no X-Forwarded-For in: ${answer}` })));

test.provider(
  "routes an app by its labels over HTTPS with the given certificate, keeps forwarded headers from the front proxy only, and leaves nothing",
  (stack) =>
    Effect.gen(function* () {
      const { front, mantis, certificate, caFile } = yield* fixture;
      yield* stack.destroy();
      const before = yield* inGuest(mantis, "docker ps -a --format '{{.Names}}'; ls -A /opt");

      const outputs = yield* stack.deploy(lab(front, mantis, certificate));
      // The certificate checks out for the proxy's name; this computer's claim is replaced by its own address.
      const here = yield* fromHere(mantis, caFile).pipe(eventually({ within: "2 minutes" }));
      const hereFor = yield* forwardedFor(here);
      expect(hereFor).not.toContain(claimed);
      // From the front proxy, the visitor's address it sends is kept.
      const viaFront = yield* fromFront(front, mantis).pipe(eventually({ within: "1 minute" }));
      const frontFor = yield* forwardedFor(viaFront);
      expect(frontFor).toContain(claimed);

      // A name no app has, and one whose labels name another network: Traefik's own 404.
      const nothing = yield* status(mantis, caFile, "nothing");
      expect(nothing).toBe("404");
      const stray = yield* status(mantis, caFile, "stray");
      expect(stray).toBe("404");

      // Its settings changed on the host and the proxy restarted: it keeps anyone's forwarded headers. A deploy puts
      // the file back and a new container reads it.
      yield* inGuest(
        mantis,
        `sed -i 's|"${front.address}"|"0.0.0.0/0"|' /opt/apps-proxy/traefik.yml && docker restart ${outputs.proxy} >/dev/null`,
      );
      const drifted = yield* fromHere(mantis, caFile).pipe(
        Effect.flatMap(forwardedFor),
        Effect.filterOrFail(Str.includes(claimed), () =>
          Unexpected.make({ message: "the changed settings are not in use yet" }),
        ),
        eventually({ within: "1 minute" }),
      );
      expect(drifted).toContain(claimed);
      yield* stack.deploy(lab(front, mantis, certificate));
      const restored = yield* fromHere(mantis, caFile).pipe(
        Effect.flatMap(forwardedFor),
        eventually({ within: "2 minutes" }),
      );
      expect(restored).not.toContain(claimed);

      yield* stack.destroy();
      const after = yield* inGuest(mantis, "docker ps -a --format '{{.Names}}'; ls -A /opt");
      expect(after).toBe(before);
    }).pipe(Effect.onError(() => stack.destroy().pipe(Effect.ignore))),
  { timeout: 600_000 },
);

test.provider(
  "refuses a front that is not one IP address, and a certificate with anything but certificates in it or for another key, declaring nothing",
  (stack) =>
    Effect.gen(function* () {
      const { front, mantis, certificate, otherKey } = yield* fixture;
      yield* stack.destroy();
      const before = yield* inGuest(mantis, "docker ps -a --format '{{.Names}}'; ls -A /opt");
      /** Why the deploy is refused. */
      const refused = (from: Dev.Guest, tls: Tls.Certificate) =>
        stack.deploy(lab(from, mantis, tls)).pipe(
          Effect.flip,
          Effect.map((error: unknown) =>
            Schema.is(Proxy.InvalidAppsProxy)(error) ? error.problems : [String(error)],
          ),
        );
      // A network: every address in it could claim a visitor's address.
      const network = yield* refused({ ...front, address: "10.0.0.0/8" }, certificate);
      expect(network).toEqual([`front ("10.0.0.0/8") is not one IP address`]);
      // Its key beside it: it would be in a file anyone on mantis reads, and in the state unsealed.
      const withKey = yield* refused(front, {
        ...certificate,
        certificate: `${certificate.certificate}${Redacted.value(certificate.key)}`,
      });
      expect(withKey).toEqual(["tls.certificate holds something other than PEM certificates"]);
      // Renewed, but the old key kept: Traefik would show its own certificate, which the front proxy refuses.
      const otherKeyed = yield* refused(front, { ...certificate, key: otherKey });
      expect(otherKeyed).toEqual(["tls.certificate's first certificate is not for tls.key"]);
      const after = yield* inGuest(mantis, "docker ps -a --format '{{.Names}}'; ls -A /opt");
      expect(after).toBe(before);
    }).pipe(Effect.ensuring(stack.destroy().pipe(Effect.ignore))),
  { timeout: 300_000 },
);
