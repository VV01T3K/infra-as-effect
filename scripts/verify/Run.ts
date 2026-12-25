// Runs one test file: in its turn, in a lane and a sandbox of its own.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- path arithmetic in pure functions, which have no services.
import * as path from "node:path";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import type { Files } from "./Inputs.ts";
import * as Lanes from "./Lanes.ts";
import * as Report from "./Report.ts";
import * as Sandbox from "./Sandbox.ts";
import * as Slots from "./Slots.ts";

export interface Job {
  /** The test file. */
  readonly test: string;
  readonly files: Files;
  /** Where its output goes. */
  readonly log: string;
  /** Files of the checkout the test sees another file in place of: a mutant. */
  readonly replaced?: Readonly<Record<string, string>>;
  /** Only the tests whose name has this in it. */
  readonly only?: string;
  /** The order its tests run in: Bun shuffles them by this number. Without one, as they are written. */
  readonly seed?: number;
  /** Whether what it ran on stays up afterwards. */
  readonly keep?: boolean;
}

export interface Result {
  readonly passed: boolean;
  /** Whether it had to be stopped, after `longest`. */
  readonly hung: boolean;
  readonly log: string;
  readonly from: number;
  readonly to: number;
  readonly outcome: Option.Option<Report.Outcome>;
  /** What it left on Docker's engine, and what couldn't be removed. */
  readonly left: ReadonlyArray<string>;
}

/** What a test file that brings up a Proxmox VE reaches. */
const stageFixture = "test/fixtures/ProxmoxVe.ts";

/** The checkout tests see themselves in, and the copy of it (./Inputs.ts) its files are shown from. */
interface Checkout {
  readonly root: string;
  readonly copy: string;
}

/**
 * How long one file may take. Tests and hooks have limits of their own (test/fixtures/Harness.ts), all shorter: this
 * ends a file that hangs outside of them, while it loads.
 */
export const longest = Duration.minutes(40);

const start = Effect.fn("Run.start")(function* ({ root, copy }: Checkout, job: Job) {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const lane = yield* Lanes.open;
  const junit = path.join(lane.temporary, "junit.xml");
  const from = yield* Clock.currentTimeMillis;
  const command = [
    process.execPath,
    "test",
    `./${job.test}`,
    // As every hook and test of the harness has (test/fixtures/Harness.ts): it only ends a hang.
    "--timeout=900000",
    "--reporter=junit",
    "--reporter-junit-suites=flat",
    `--reporter-outfile=${junit}`,
    ...(job.seed === undefined ? [] : [`--seed=${job.seed}`]),
    ...(job.only === undefined ? [] : [`--test-name-pattern=${RegExp.escape(job.only)}`]),
  ];
  const args = Sandbox.args({
    root,
    copy,
    lane,
    files: job.files,
    replaced: job.replaced ?? {},
    environment: job.keep === true ? { IAE_KEEP: "1" } : {},
    command,
  });
  const exitCode = yield* spawner.spawn(ChildProcess.make("bwrap", args)).pipe(
    Effect.flatMap((child) =>
      Effect.andThen(child.all.pipe(Stream.run(fs.sink(job.log))), child.exitCode),
    ),
    Effect.scoped,
    Effect.timeoutOption(longest),
  );
  const to = yield* Clock.currentTimeMillis;
  const xml = yield* fs.readFileString(junit).pipe(Effect.option);
  const outcome = yield* Option.match(xml, {
    onNone: () => Effect.succeedNone,
    onSome: (text) => Report.outcome({ file: job.test, xml: text }),
  });
  const { left, stuck } = job.keep === true ? { left: [], stuck: [] } : yield* Lanes.clear(lane);
  // Bun answers 0 also when every test was skipped or none ran. What `only` leaves out counts as skipped.
  const ran = Option.exists(
    outcome,
    ({ tests, skipped }) => tests > skipped && (skipped === 0 || job.only !== undefined),
  );
  return {
    passed:
      Option.exists(exitCode, (code) => Number(code) === 0) &&
      left.length === 0 &&
      stuck.length === 0 &&
      ran,
    hung: Option.isNone(exitCode),
    left: [...left, ...stuck],
    log: job.log,
    from,
    to,
    outcome,
  } satisfies Result;
}, Effect.scoped);

/** Runs jobs of `checkout` in turn: first come, first served in this run, then among this computer's. */
export const runner = Effect.fn("Run.runner")(function* (checkout: Checkout) {
  const fileTurns = yield* Semaphore.make(Slots.files.locks.length);
  const stageTurns = yield* Semaphore.make(Slots.stages.locks.length);
  // A slot is waited for before the test starts, so the wait counts against none of its limits.
  return (job: Job) => {
    // The whole lab fills the computer by itself.
    const take = Str.endsWith(".lab.test.ts")(job.test) ? "all" : "one";
    const onFile = Slots.hold(Slots.files, take).pipe(
      Effect.andThen(start(checkout, job)),
      Effect.scoped,
      fileTurns.withPermits(take === "all" ? Slots.files.locks.length : 1),
    );
    return job.files[stageFixture] === undefined
      ? onFile
      : Slots.hold(Slots.stages, take).pipe(
          Effect.andThen(onFile),
          Effect.scoped,
          stageTurns.withPermits(take === "all" ? Slots.stages.locks.length : 1),
        );
  };
});
