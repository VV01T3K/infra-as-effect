/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks fail with any, mapped at once. */
// Fixture resources as an Alchemy stack in this worktree's state (`.alchemy`), so what a killed run made is in state
// and the next run with the same name destroys it: Alchemy's durable scratch stacks (@alchemy.run/test's
// `scratchStack`), outside a test file.
import { fileURLToPath } from "node:url";
import * as Core from "@alchemy.run/test/Core";
import type { StackServices } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type * as Layer from "effect/Layer";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Owner from "../../src/lib/Owner.ts";
import { hex } from "./Docker.ts";

export class FixtureStackError extends Schema.TaggedError<
  FixtureStackError,
  { readonly brand: unique symbol }
>()("FixtureStackError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** This worktree's checkout. */
export const root = fileURLToPath(new URL("../..", import.meta.url));

const dotAlchemy = fileURLToPath(new URL("../../.alchemy", import.meta.url));

/**
 * Eight hex digits naming this checkout, for Docker names that must differ between checkouts: drawn once and kept in
 * its `.alchemy`, so two checkouts at the same path (CI jobs sharing a Docker engine) differ too. Kept as a symbolic
 * link's target: making it is one atomic step, so the first process wins and the others read its value.
 */
export const worktree = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const directory = `${dotAlchemy}/fixtures`;
  const file = `${directory}/id`;
  yield* fs.makeDirectory(directory, { recursive: true });
  const drawn = yield* Random.nextIntBetween(0, 0xffff_ffff);
  yield* fs
    .symlink(hex(drawn), file)
    .pipe(Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.void));
  return yield* fs.readLink(file);
}).pipe(Effect.orDie);

const failed = (name: string, step: string) => (cause: unknown) =>
  FixtureStackError.make({
    message: `fixture stack ${name}: ${step} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
    cause,
  });

/**
 * Opens the fixture stack `name` for the enclosing scope: destroys what an earlier run left in it, and destroys it
 * again when the scope closes. `deploy` (re)declares its resources; call it again with another set to change them.
 * Runs that may overlap need names of their own: two runs of one name share the stack. `directory` is the stack's
 * own, empty at the start and removed after the stack: for files its containers mount. Also removes the temporary
 * directories of runs whose process is gone (`Owner.sweep`).
 */
export const make = Effect.fn("FixtureStack.make")(function* <ROut>(
  name: string,
  providers: Layer.Layer<ROut, never, StackServices>,
) {
  const fs = yield* FileSystem.FileSystem;
  const directory = `${dotAlchemy}/fixtures/${name}`;
  const options: Core.MakeOptions<ROut> = {
    providers,
    // Local providers (`ProviderLayer.dual`), as `alchemy dev` runs them.
    dev: true,
    sidecar: false,
    dotAlchemy,
    stage: "fixtures",
  };
  const stack = Core.scratchStack(options, name, "fixtures");
  const run = <A>(step: string, effect: Core.TestEffect<A>) =>
    Core.toEffect(effect, options).pipe(Effect.mapError(failed(name, step)));
  // The directory goes only once no container mounts from it: Docker makes a missing bind source again, as root.
  const reset = fs
    .remove(directory, { recursive: true, force: true })
    .pipe(
      Effect.andThen(fs.makeDirectory(directory, { recursive: true })),
      Effect.mapError(failed(name, "emptying its directory")),
    );
  yield* Effect.acquireRelease(
    run("removing an earlier run's", stack.destroy()).pipe(Effect.andThen(reset)),
    () =>
      run("destroying", stack.destroy()).pipe(
        Effect.andThen(fs.remove(directory, { recursive: true, force: true })),
        Effect.orDie,
      ),
  );
  // After this stack's containers, which may mount from a temporary directory.
  yield* Owner.sweep.pipe(Effect.mapError(failed(name, "removing what killed runs left")));
  return {
    directory,
    deploy: <A, E>(resources: Effect.Effect<A, E, ROut | StackServices>) =>
      run("deploying", stack.deploy(resources)),
  };
});
