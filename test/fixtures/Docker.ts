// What every fixture and test that drives Docker directly shares.
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Schedule from "effect/Schedule";
import * as Str from "effect/String";
import * as DockerImage from "../../src/lib/DockerImage.ts";
import * as Process from "../../src/lib/Process.ts";
import type { PinnedImage } from "../../src/Target.ts";

/** Full `name:tag` reference of a pinned image. */
export const imageRef = (image: PinnedImage) => `${image.name}:${image.tag}`;

/** The image the dev guests are built on, pinned by digest. */
export const alpineImage: PinnedImage = {
  name: "docker.io/library/alpine",
  tag: "3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf",
};

/** Small HTTP echo server for proxy and guest tests, pinned by digest. */
export const whoamiImage: PinnedImage = {
  name: "docker.io/traefik/whoami",
  tag: "v1.12.0@sha256:c4717a8d1f0134a7444e24f881160e033991f23027c6c5a9a3f8fd22e70d1d44",
};

/** `smbclient` in a container on this computer, built once per content hash from Alpine's `samba-client`. */
export const smbclientImage = DockerImage.buildInlineOnce({
  name: "smbclient",
  dockerfile: `FROM ${imageRef(alpineImage)}\nRUN apk add --no-cache samba-client\n`,
});

/** Runs `docker` with `args`; its output, trimmed. */
export const docker = Effect.fnUntraced(function* (
  args: ReadonlyArray<string>,
  options?: { readonly stdin?: string },
) {
  const output = yield* Process.run("docker", args, options);
  return Str.trim(output);
});

/** The container's address on `network`. */
export const addressOn = Effect.fnUntraced(function* (container: string, network: string) {
  return yield* docker([
    "inspect",
    "--format",
    `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`,
    container,
  ]);
});

/** `n` as eight hex digits. */
export const hex = (n: number) => Str.padStart((n >>> 0).toString(16), 8, "0");

/** Default CPU cap for dev-guest containers: at most 2, never exceeding what the Docker daemon sees. */
export const defaultGuestCpus = Effect.gen(function* () {
  const output = yield* docker(["info", "--format", "{{.NCPU}}"]);
  const available = Number.parseInt(output, 10);
  if (!Number.isInteger(available) || available < 1 || `${available}` !== output) {
    return yield* Process.CommandError.make({
      command: "docker info --format {{.NCPU}}",
      stderr: `unexpected NCPU output: '${output}'`,
    });
  }
  return Math.min(2, available);
});

interface EventuallyOptions {
  /** @default "500 millis" */
  readonly every?: Duration.Input;
  /** @default "60 seconds" */
  readonly within?: Duration.Input;
}

/** Retries `effect` every `every` until it succeeds or `within` has passed. */
export const eventually: {
  (
    options?: EventuallyOptions,
  ): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  <A, E, R>(effect: Effect.Effect<A, E, R>, options?: EventuallyOptions): Effect.Effect<A, E, R>;
} = Function.dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R>(effect: Effect.Effect<A, E, R>, options: EventuallyOptions = {}) =>
    Effect.retry(effect, {
      schedule: Schedule.spaced(options.every ?? "500 millis").pipe(
        Schedule.upTo({ duration: options.within ?? "60 seconds" }),
      ),
    }),
);
