/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks fail with any, mapped at once. */
// Fixture resources as an Alchemy stack in this worktree's state (`.alchemy`), so what a killed run made is in state
// and the next run with the same name destroys it: Alchemy's durable scratch stacks (@alchemy.run/test's
// `scratchStack`), outside a test file.
import { fileURLToPath } from "node:url";
import * as Core from "@alchemy.run/test/Core";
import * as Drift from "alchemy/Drift";
import type { Input } from "alchemy/Input";
import * as Plan from "alchemy/Plan";
import type { StackServices } from "alchemy/Stack";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Hash from "effect/Hash";
import type * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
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

/**
 * The lane `bun run verify` runs this test file in (scripts/verify/Lanes.ts): its id, and where its state is, by the
 * path on the host, from where Docker mounts the fixtures' directories. Without one, the checkout's `.alchemy`.
 */
const Lane = Config.all({
  id: Config.option(Config.String("IAE_LANE")),
  state: Config.String("IAE_LANE_STATE").pipe(
    Config.withDefault(fileURLToPath(new URL("../../.alchemy", import.meta.url))),
  ),
});

/**
 * Eight hex digits for Docker names that must differ between runs that may overlap: the lane's, or else this
 * checkout's, drawn once and kept in its `.alchemy`, so two checkouts at the same path differ too. Kept as a symbolic
 * link's target: making it is one atomic step, so the first process wins and the others read its value.
 */
export const worktree = Effect.gen(function* () {
  const { id, state } = yield* Lane;
  if (Option.isSome(id)) return id.value;
  const fs = yield* FileSystem.FileSystem;
  const directory = `${state}/fixtures`;
  const file = `${directory}/id`;
  yield* fs.makeDirectory(directory, { recursive: true });
  const drawn = yield* Random.nextIntBetween(0, 0xffff_ffff);
  yield* fs
    .symlink(hex(drawn), file)
    .pipe(Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.void));
  return yield* fs.readLink(file);
}).pipe(Effect.orDie);

/**
 * Fixture networks take a /27 of 172.16.0.0/16, outside Docker's default pools: those hold about 30 networks on an
 * engine, fewer than two runs' fixtures need at once.
 */
const subnets = 2048;

/** The `slot`th /27 of 172.16.0.0/16. */
const subnetAt = (slot: number) => `172.16.${slot >> 3}.${(slot % 8) * 32}/27`;

/** What Docker answers to a network whose subnet another network on the engine holds. */
const overlaps = (error: FixtureStackError) =>
  Str.includes("Pool overlaps with other one on this address space")(error.message);

const failed = (name: string, step: string) => (cause: unknown) =>
  FixtureStackError.make({
    message: `fixture stack ${name}: ${step} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
    cause,
  });

/** What `plan` would change. */
export const changes = (plan: Plan.Plan) =>
  Arr.map(
    Arr.filter(Plan.describePlan(plan).resources, ({ action }) => action !== "noop"),
    ({ fqn, resourceType, action }) => `${fqn} (${resourceType}): ${action}`,
  );

/** What `alchemy drift` finds in the scratch `stack` that isn't as its last deploy left it, of what it can read. */
export const drifted = (stack: Core.ScratchStack) =>
  Drift.detect(stack).pipe(
    Effect.map((found) =>
      Arr.map(
        Arr.filter(
          Record.values(found.resources),
          ({ action }) => action === "drifted" || action === "missing",
        ),
        ({ fqn, resourceType, action }) => `${fqn} (${resourceType}): ${action}`,
      ),
    ),
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the scratch's state, which only it has.
    Effect.provide(stack.state),
  );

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
  /**
   * `durable: false` keeps the state in memory, for a stack whose resources all live in a stage made again for each
   * run (test/fixtures/ProxmoxVe.ts): what a killed run made is gone with its stage, and nothing is left to destroy.
   */
  options: { readonly durable?: boolean } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const { state: dotAlchemy } = yield* Lane.pipe(Effect.orDie);
  const directory = `${dotAlchemy}/fixtures/${name}`;
  const made: Core.MakeOptions<ROut> = {
    providers,
    // Local providers (`ProviderLayer.dual`), as `alchemy dev` runs them.
    dev: true,
    sidecar: false,
    dotAlchemy,
    stage: "fixtures",
  };
  const stack =
    options.durable === false
      ? Core.scratchStack(made, name)
      : Core.scratchStack(made, name, "fixtures");
  const run = <A>(step: string, effect: Core.TestEffect<A>) =>
    Core.toEffect(effect, made).pipe(Effect.mapError(failed(name, step)));
  // The directory goes only once no container mounts from it: Docker makes a missing bind source again, as root.
  const reset = fs
    .remove(directory, { recursive: true, force: true })
    .pipe(
      Effect.andThen(fs.makeDirectory(directory, { recursive: true })),
      Effect.mapError(failed(name, "emptying its directory")),
    );
  // `bun run verify --keep`: what a failed test ran on stays up to be looked at, until the next run of the name.
  const keep = yield* Config.option(Config.String("IAE_KEEP")).pipe(Effect.orDie);
  yield* Effect.acquireRelease(
    run("removing an earlier run's", stack.destroy()).pipe(Effect.andThen(reset)),
    () =>
      Option.isSome(keep)
        ? Effect.logInfo(`fixture stack ${name}: left up`)
        : run("destroying", stack.destroy()).pipe(
            Effect.andThen(fs.remove(directory, { recursive: true, force: true })),
            Effect.orDie,
          ),
  );
  // After this stack's containers, which may mount from a temporary directory.
  yield* Owner.sweep.pipe(Effect.mapError(failed(name, "removing what killed runs left")));
  const deploy = <A, E>(resources: Effect.Effect<A, E, ROut | StackServices>) =>
    run("deploying", stack.deploy(resources));
  // Other checkouts on the engine take subnets too, so the first one free is taken, starting where this checkout's
  // stack of this name starts; Docker refuses a subnet another network holds. Kept for the stack's later deploys.
  const subnet = yield* Ref.make(Option.none<string>());
  const first = (Hash.string(`${yield* worktree}/${name}`) >>> 0) % subnets;
  const deployOnSubnet = <A, E>(
    resources: (subnet: string) => Effect.Effect<A, E, ROut | StackServices>,
  ) => {
    const attempt = (tried: number): Effect.Effect<Input.Resolve<A>, FixtureStackError> => {
      const candidate = subnetAt((first + tried) % subnets);
      return deploy(resources(candidate)).pipe(
        Effect.tap(() => Ref.set(subnet, Option.some(candidate))),
        Effect.catchIf(
          (error) => overlaps(error) && tried + 1 < subnets,
          () => attempt(tried + 1),
        ),
      );
    };
    return Ref.get(subnet).pipe(
      Effect.flatMap(
        Option.match({ onSome: (kept) => deploy(resources(kept)), onNone: () => attempt(0) }),
      ),
    );
  };
  return {
    directory,
    deploy,
    /** What deploying `resources` would change. */
    changes: <A, E>(resources: Effect.Effect<A, E, ROut | StackServices>) =>
      run("planning", stack.plan(resources)).pipe(Effect.map(changes)),
    /** `drifted`, of this stack. */
    drifted: run("checking for drift", Core.withProviders(drifted(stack), made, stack.name)),
    /**
     * Deploys `resources`, giving their Docker network a subnet no other network on the engine holds: a /27 of
     * 172.16.0.0/16, the same for every deploy of the stack.
     */
    deployOnSubnet,
  };
});
