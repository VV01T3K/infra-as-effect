// Pebble, Let's Encrypt's test ACME server, and its challenge test server: the ACME side of a stage that must never
// reach a real one. Both run next to Traefik on its target; Traefik joins their network.
import * as Docker from "@alchemy.run/docker";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as Str from "effect/String";
import * as DockerImage from "../../src/lib/DockerImage.ts";
import * as Process from "../../src/lib/Process.ts";
import { type PinnedImage, pinnedImage, type Target } from "../../src/Target.ts";

export const pebble: PinnedImage = {
  name: "ghcr.io/letsencrypt/pebble",
  tag: "2.10.3@sha256:0c81f05db371f436c97fb894bd6d2ab8fc9c8e2ce40f8bef8a8e15941bcd75ef",
};
export const challtestsrv: PinnedImage = {
  name: "ghcr.io/letsencrypt/pebble-challtestsrv",
  tag: "2.10.3@sha256:0152c8cb506e2ecba2900ed47d23932e27e3e6575a7d2c8ef93c7719ee3dea4c",
};

const ref = (image: PinnedImage) => `${image.name}:${image.tag}`;

/**
 * Pebble's test CA, which signs the certificate its ACME API serves: read from its image on this computer, through a
 * container that is created, copied from and removed in its own scope, not the caller's.
 */
export const pebbleCa = Effect.gen(function* () {
  yield* DockerImage.ensurePulled(ref(pebble));
  const created = yield* Effect.acquireRelease(
    Process.run("docker", [
      "create",
      "--label",
      "infra-as-effect.test=pebble-ca",
      ref(pebble),
    ]).pipe(Effect.map(Str.trim)),
    (id) => Process.run("docker", ["rm", "--volumes", id]).pipe(Effect.orDie),
  );
  return yield* Process.run("docker", ["cp", `${created}:/test/certs/pebble.minica.pem`, "-"]).pipe(
    Effect.flatMap((tar) => Process.run("tar", ["-xO"], { stdin: tar })),
  );
}).pipe(Effect.scoped);

/**
 * Pebble and its DNS server on `target`, on an internal network of their own (`network`): Traefik's `acme` for it
 * is `acme(ca)`. `network` is known only once both have started, so Traefik, which joins it, starts after them: its
 * ACME client tries once at start and not again until its routes change.
 */
export const Pebble = (target: Target) =>
  Effect.gen(function* () {
    const network = yield* Docker.Network("acme", { context: target.context, internal: true });
    const testServer = yield* Docker.Container("challtestsrv", {
      context: target.context,
      image: yield* pinnedImage("challtestsrv-image", challtestsrv, target),
      // Only its DNS server and management API.
      command: ["-http01", "", "-https01", "", "-tlsalpn01", "", "-doh", ""],
      networks: [{ name: network.name, aliases: ["challtestsrv"] }],
      dnsSearch: ["."],
      start: true,
    });
    const server = yield* Docker.Container("pebble", {
      context: target.context,
      image: yield* pinnedImage("pebble-image", pebble, target),
      command: ["-config", "/test/config/pebble-config.json", "-dnsserver", "challtestsrv:8053"],
      // No pause before validating, and no nonces refused at random.
      environment: { PEBBLE_VA_NOSLEEP: "1", PEBBLE_WFE_NONCEREJECT: "0" },
      networks: [{ name: network.name, aliases: ["pebble"] }],
      dnsSearch: ["."],
      start: true,
    });
    return {
      network: Output.all(network.name, testServer.name, server.name).pipe(
        Output.map(([name]) => name),
      ),
      container: server.name,
    };
  });

/** Traefik's ACME settings for the Pebble `Pebble` runs, whose CA is `ca` (`pebbleCa`). */
export const acme = ({ ca, email }: { readonly ca: string; readonly email: string }) => ({
  server: "https://pebble:14000/dir",
  email,
  dns: {
    provider: "challtestsrv" as const,
    url: "http://challtestsrv:8055",
    resolver: "challtestsrv:8053",
  },
  ca,
});
