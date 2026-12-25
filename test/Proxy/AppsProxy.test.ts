/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// The apps' proxy in a dev guest (mantis), an app on its network with the Platform's route labels, and a second
// guest as the front proxy (zoltan): only that guest's forwarded headers are kept, also after its settings drift. Nothing reaches the lab.
import { expect } from "bun:test";
import * as Docker from "@alchemy.run/docker";
import * as Output from "alchemy/Output";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as DockerImage from "../../src/lib/DockerImage.ts";
import * as Process from "../../src/lib/Process.ts";
import { type Outputs, routeLabels } from "../../src/Platform/Contract.ts";
import * as DockerSsh from "../../src/providers/Docker/index.ts";
import * as Host from "../../src/providers/Host/index.ts";
import * as Proxy from "../../src/Proxy/index.ts";
import { pinnedImage, type Target } from "../../src/Target.ts";
import * as Dev from "../fixtures/DevGuests.ts";
import { alpineImage, docker, eventually, imageRef, whoamiImage } from "../fixtures/Docker.ts";
import * as Test from "../fixtures/Harness.ts";
import * as Tls from "../fixtures/Tls.ts";
import { confinementOf } from "./confinement.ts";

const whoami = whoamiImage;

/** OpenSSL with post-quantum key exchange, whatever this computer's knows. */
const opensslImage = DockerImage.buildInlineOnce({
  name: "openssl",
  dockerfile: `FROM ${imageRef(alpineImage)}\nRUN apk add --no-cache openssl\nENTRYPOINT ["openssl"]\n`,
});

/** The proxy's name, as the front proxy asks for it. */
const serverName = "mantis.lab.example.test";
const domain = "example.test";
/** An address the visitor claims to come from. */
const claimed = "203.0.113.7";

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
    const { stage, directory } = yield* harness.start({ name: "apps-proxy", guests: 2 });
    const front = yield* Effect.fromOption(Arr.get(stage.guests, 0));
    const mantis = yield* Effect.fromOption(Arr.get(stage.guests, 1));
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
    return {
      network: stage.network,
      front,
      mantis,
      certificate,
      otherKey: other.key,
      caFile: path.join(tls, "ca.pem"),
    };
  }),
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
    "60",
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
  Dev.inGuest(
    front,
    `wget -q -O - --no-check-certificate --header 'Host: shop.${domain}' --header 'X-Forwarded-For: ${claimed}' https://${mantis.address}/`,
  );

/** The HTTP status the proxy answers `<name>.<domain>` with. */
const status = (mantis: Dev.Guest, caFile: string, name: string) =>
  Process.run("curl", [
    "--silent",
    "--max-time",
    "60",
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
      const { network, front, mantis, certificate, caFile } = yield* fixture;
      yield* stack.destroy();
      const before = yield* Dev.inGuest(mantis, "docker ps -a --format '{{.Names}}'; ls -A /opt");

      const outputs = yield* stack.deploy(lab(front, mantis, certificate));
      // The certificate checks out for the proxy's name; this computer's claim is replaced by its own address.
      const here = yield* fromHere(mantis, caFile).pipe(eventually());
      const hereFor = yield* forwardedFor(here);
      expect(hereFor).not.toContain(claimed);
      // From the front proxy, the visitor's address it sends is kept.
      const viaFront = yield* fromFront(front, mantis).pipe(eventually());
      const frontFor = yield* forwardedFor(viaFront);
      expect(frontFor).toContain(claimed);

      // Only post-quantum: a client that offers just the classical exchange is refused, the hybrid one is taken.
      const openssl = yield* opensslImage;
      const handshake = (group: string) =>
        docker([
          "run",
          "--rm",
          "--name",
          `${network}-openssl`,
          "--network",
          network,
          "--dns-search",
          ".",
          openssl,
          "s_client",
          "-connect",
          `${mantis.address}:443`,
          "-servername",
          serverName,
          "-groups",
          group,
        ]);
      const hybrid = yield* handshake("X25519MLKEM768");
      expect(hybrid).toContain("Negotiated TLS1.3 group: X25519MLKEM768");
      const classical = yield* Effect.flip(handshake("X25519"));
      expect(classical.message).toContain("handshake failure");

      // A name no app has, and one whose labels name another network: Traefik's own 404.
      const nothing = yield* status(mantis, caFile, "nothing");
      expect(nothing).toBe("404");
      const stray = yield* status(mantis, caFile, "stray");
      expect(stray).toBe("404");

      const confined = yield* confinementOf(mantis)(outputs.proxy);
      expect(confined).toBe(
        "privileged=false readonly=false drop=[] [no-new-privileges] socket=read-only ports=443/tcp",
      );

      // Its settings changed on the host and the proxy restarted: it keeps anyone's forwarded headers. A deploy puts
      // the file back and a new container reads it.
      yield* Dev.inGuest(
        mantis,
        `sed -i 's|"${front.address}"|"0.0.0.0/0"|' /opt/apps-proxy/traefik.yml && docker restart ${outputs.proxy} >/dev/null`,
      );
      const drifted = yield* fromHere(mantis, caFile).pipe(
        Effect.flatMap(forwardedFor),
        Effect.filterOrFail(Str.includes(claimed), () =>
          Unexpected.make({ message: "the changed settings are not in use yet" }),
        ),
        eventually(),
      );
      expect(drifted).toContain(claimed);
      yield* stack.deploy(lab(front, mantis, certificate));
      const restored = yield* fromHere(mantis, caFile).pipe(
        Effect.flatMap(forwardedFor),
        eventually(),
      );
      expect(restored).not.toContain(claimed);

      yield* stack.destroy();
      const after = yield* Dev.inGuest(mantis, "docker ps -a --format '{{.Names}}'; ls -A /opt");
      expect(after).toBe(before);
    }).pipe(Effect.onError(() => stack.destroy().pipe(Effect.ignore))),
);

test.provider(
  "refuses a front that is not one IP address, and a certificate with anything but certificates in it or for another key, declaring nothing",
  (stack) =>
    Effect.gen(function* () {
      const { front, mantis, certificate, otherKey } = yield* fixture;
      yield* stack.destroy();
      const before = yield* Dev.inGuest(mantis, "docker ps -a --format '{{.Names}}'; ls -A /opt");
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
      // Renewed, but the old key kept: Traefik would fail to load the pair and have no certificate to serve.
      const otherKeyed = yield* refused(front, { ...certificate, key: otherKey });
      expect(otherKeyed).toEqual(["tls.certificate's first certificate is not for tls.key"]);
      const after = yield* Dev.inGuest(mantis, "docker ps -a --format '{{.Names}}'; ls -A /opt");
      expect(after).toBe(before);
    }).pipe(Effect.ensuring(stack.destroy().pipe(Effect.ignore))),
);
