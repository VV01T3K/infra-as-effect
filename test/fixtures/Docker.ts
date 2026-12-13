// What every fixture and test that drives Docker directly shares.
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Schedule from "effect/Schedule";
import * as Str from "effect/String";
import * as Process from "../../src/lib/Process.ts";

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
