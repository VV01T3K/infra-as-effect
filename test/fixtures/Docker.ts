// What every fixture and test that drives Docker directly shares.
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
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
  /** The container that has to answer: once it has ended, waiting is over. */
  readonly container?: string;
}

/** Whether `container` ended or is gone, so nothing in it will answer any more. */
const ended = (container: string) =>
  Process.exec("docker", ["inspect", "--format", "{{.State.Status}}", container]).pipe(
    Effect.map(
      ({ exitCode, stdout }) =>
        exitCode !== 0 || /^(?:exited|dead|removing)$/.test(Str.trim(stdout)),
    ),
    Effect.orElseSucceed(() => false),
  );

/** How long `eventually` tries: enough for any loaded computer, and short of a test's own limit (`Harness.ts`). */
const patience = Duration.minutes(5);

/**
 * Retries `effect` until it succeeds. It gives up when `container` has ended, or after five minutes: how long something
 * takes is no result. While waiting, the test's log says every 30 seconds what is still wrong.
 */
export const eventually: {
  (
    options?: EventuallyOptions,
  ): <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R | ChildProcessSpawner.ChildProcessSpawner>;
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    options?: EventuallyOptions,
  ): Effect.Effect<A, E, R | ChildProcessSpawner.ChildProcessSpawner>;
} = Function.dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R>(effect: Effect.Effect<A, E, R>, options: EventuallyOptions = {}) =>
    Effect.gen(function* () {
      let told = yield* Clock.currentTimeMillis;
      const started = told;
      return yield* effect.pipe(
        Effect.tapCause((cause) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            if (now - told < 30_000) return;
            told = now;
            yield* Console.log(
              `still waiting after ${Math.round((now - started) / 1000)} s: ${Cause.pretty(cause)}`,
            );
          }),
        ),
        Effect.retry({
          schedule: Schedule.spaced(options.every ?? "500 millis").pipe(
            Schedule.upTo({ duration: patience }),
          ),
          until: () =>
            options.container === undefined ? Effect.succeed(false) : ended(options.container),
        }),
      );
    }),
);
