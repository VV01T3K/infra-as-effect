// `bun run verify [test files]`: runs each test file whose inputs haven't passed yet, alone in a process and a sandbox
// of its own, and says for each failure what is known about it. docs/verification.md is the guide.
import * as os from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- path arithmetic in pure functions, which have no services.
import * as path from "node:path";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Arr from "effect/Array";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Process from "../src/lib/Process.ts";
import * as Evidence from "./verify/Evidence.ts";
import * as Inputs from "./verify/Inputs.ts";
import * as Lanes from "./verify/Lanes.ts";
import * as Passes from "./verify/Passes.ts";
import * as Report from "./verify/Report.ts";
import * as Run from "./verify/Run.ts";
import * as Sandbox from "./verify/Sandbox.ts";
import * as Slots from "./verify/Slots.ts";

/** The computer or the checkout can't run the tests: that says nothing about the code. */
class NotTested extends Schema.TaggedError<NotTested, { readonly brand: unique symbol }>()(
  "NotTested",
  { message: Schema.String },
) {}

/** The checkout: `bun run` starts scripts in it. */
const root = process.cwd();

/** A run's logs and evidence, kept for a day and for the last `keptRuns` runs. */
const runs = path.join(Slots.cache, "runs");
const keptRuns = 30;

const seconds = (milliseconds: number) => `${(milliseconds / 1000).toFixed(1)} s`;
const day = (milliseconds: number) =>
  DateTime.makeUnsafe(milliseconds).pipe(
    DateTime.formatIso,
    Str.slice(0, 16),
    Str.replace("T", " "),
  );

const missing = (message: string) => Effect.fail(NotTested.make({ message }));

/** Whether `command` runs here and is content. */
const works = (command: string, args: ReadonlyArray<string>) =>
  Process.exec(command, args).pipe(
    Effect.map(({ exitCode }) => exitCode === 0),
    Effect.orElseSucceed(() => false),
  );

/** Fails unless this computer can run the tests, naming what is missing: else dozens of hooks fail over one cause. */
const preflight = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* works("bwrap", ["--ro-bind", "/", "/", "true"]))) {
    return yield* missing("bubblewrap (bwrap) isn't installed or may not make user namespaces");
  }
  if (!(yield* works("docker", ["info"]))) return yield* missing("Docker's engine doesn't answer");
  if (!(yield* fs.exists("/dev/kvm"))) return yield* missing("there is no /dev/kvm");
  // A VPN's exit node takes Docker's networks along unless told not to: then every guest is out of reach.
  const route = yield* Process.exec("ip", ["route", "get", "172.17.0.2"]);
  if (!Str.includes("dev docker0")(route.stdout)) {
    return yield* missing(
      `Docker's networks are routed elsewhere (a VPN's exit node?): ${Str.trim(route.stdout)}`,
    );
  }
  return undefined;
});

/** The first failure of a run, or that no test reported one. */
const firstFailure = (result: Run.Result) =>
  result.outcome.pipe(
    Option.flatMap(({ failures }) => Arr.head(failures)),
    Option.getOrElse(() => ({ test: "no test reported a failure", error: "" })),
  );

/** An error's first line, without what differs in every run: ids, addresses, times. */
const headline = (error: string) =>
  Str.replaceAll(/[0-9a-f-]*[0-9][0-9a-f.:-]*/g, "#")(Str.split(Str.trim(error), "\n")[0]);

/** Keeps every CPU busy for the enclosing scope, as a loaded computer does. */
const load = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  yield* Effect.forEach(
    Arr.range(1, os.availableParallelism()),
    () => spawner.spawn(ChildProcess.make("sh", ["-c", "while :; do :; done"])),
    { concurrency: "unbounded", discard: true },
  );
});

const verify = Effect.fn("verify")(function* (options: {
  readonly named: ReadonlyArray<string>;
  readonly all: boolean;
  readonly times: number;
  readonly loaded: boolean;
  readonly seed: Option.Option<number>;
  readonly keep: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const started = yield* Clock.currentTimeMillis;
  yield* preflight;
  yield* Sandbox.prepare();
  yield* Lanes.sweep;
  yield* Passes.sweep;

  const [checkout, platform] = yield* Effect.all([Inputs.checkout(root), Inputs.platform(root)], {
    concurrency: "unbounded",
  });
  const isNamed = (test: string) =>
    Arr.some(options.named, (name) => Str.includes(path.normalize(name))(test));
  const tests = Arr.filter(
    Record.keys(checkout),
    (file) =>
      /^test\/.*\.test\.ts$/.test(file) &&
      // The lab from nothing: named only (`bun run lab:check`), as it fills the computer by itself.
      (options.named.length === 0 ? !Str.endsWith(".lab.test.ts")(file) : isNamed(file)),
  );
  if (tests.length === 0) return yield* NotTested.make({ message: "no test file has that name" });
  const planned = yield* Effect.forEach(
    tests,
    (test) =>
      Effect.gen(function* () {
        const inputs = Inputs.inputs({
          platform,
          files: Inputs.reached({ checkout, test }),
        });
        const [pass, last] = yield* Effect.all([Passes.of(inputs.key), Passes.last(test)], {
          concurrency: "unbounded",
        });
        return { test, inputs, pass, last };
      }),
    { concurrency: "unbounded" },
  );
  const again = options.all || options.times > 1;
  const toRun = Arr.sort(
    Arr.filter(planned, ({ pass }) => again || Option.isNone(pass)),
    // The longest first, and before them those never timed.
    Order.mapInput(Order.flip(Order.Number), ({ last }: (typeof planned)[number]) =>
      Option.match(last, { onNone: () => Infinity, onSome: ({ milliseconds }) => milliseconds }),
    ),
  );
  yield* Console.log(
    `${tests.length} test files: ${tests.length - toRun.length} passed before with the same inputs, ${toRun.length} to run`,
  );
  if (toRun.length === 0) return true;

  const directory = path.join(runs, `${Str.replaceAll(/[ :]/g, "-")(day(started))}-${process.pid}`);
  yield* fs.makeDirectory(directory, { recursive: true });
  const evidence = yield* Evidence.record(directory);
  if (options.loaded) yield* load;

  // With the logs, so that what a killed run leaves of it goes with them.
  const copy = yield* Inputs.copy(checkout, directory);
  const runJob = yield* Run.runner({ root, copy });
  // Tests mustn't need the ones written before them, so they are shuffled: by the inputs, so that the same inputs always
  // run in the same order, and in another order each time of `--times`.
  const seedOf = ({ inputs }: (typeof planned)[number], round: number) =>
    Option.getOrElse(
      options.seed,
      () => (Number.parseInt(Str.slice(0, 8)(inputs.key), 16) + round - 1) % 2 ** 32,
    );
  const run = (
    { test, inputs }: (typeof planned)[number],
    { attempt, seed }: { readonly attempt: string; readonly seed?: number },
  ) =>
    runJob({
      test,
      files: inputs.files,
      log: path.join(directory, `${Str.replaceAll("/", "-")(test)}${attempt}.log`),
      keep: options.keep,
      ...(seed === undefined ? {} : { seed }),
    });

  const passes: Record<string, number> = {};
  /** Records a pass once the file passed every time it was to run; one failure takes back an older pass, too. */
  const remember = Effect.fnUntraced(function* (
    { test, inputs }: (typeof planned)[number],
    result: Run.Result,
  ) {
    if (!result.passed) return yield* Passes.forget(inputs.key);
    const count = (passes[test] ?? 0) + 1;
    passes[test] = count;
    // An order asked for isn't the one these inputs have to pass in.
    if (count === options.times && Option.isNone(options.seed))
      yield* Passes.add(test, inputs, result.to - result.from);
    return undefined;
  });

  const explain = Effect.fnUntraced(function* (
    { test, inputs, pass, last }: (typeof planned)[number],
    result: Run.Result,
    seed: number,
  ) {
    const { computer, containers, kernel } = yield* evidence.between(result.from, result.to);
    const text = yield* fs.readFileString(result.log);
    const failures = Option.match(result.outcome, {
      onNone: () => [],
      onSome: (outcome) => outcome.failures,
    });
    const [first, ...others] = failures;
    const same = Option.orElse(pass, () => Option.filter(last, ({ key }) => key === inputs.key));
    const known = Option.isSome(same)
      ? seed === seedOf({ test, inputs, pass, last }, 1)
        ? `NOT DETERMINISTIC: the same inputs passed on ${day(same.value.at)}`
        : `NOT DETERMINISTIC, or its tests depend on their order: the same inputs passed in another on ${day(same.value.at)}`
      : Option.match(last, {
          onNone: () => "it has no pass on record",
          onSome: ({ files, at }) =>
            `changed since it passed on ${day(at)}: ${Arr.join(Report.changed({ before: files, now: inputs.files }), ", ") || "the packages or this computer's programs"}`,
        });
    const lines = [
      `FAILED ${test} (${seconds(result.to - result.from)})`,
      ...(result.hung
        ? [`  stopped after ${Duration.format(Run.longest)}: it hangs outside its tests and hooks`]
        : []),
      ...(first === undefined
        ? [
            "  no test reported a failure; its log ends:",
            Report.excerpt(20)(Str.takeRight(1500)(text)),
          ]
        : [
            `  ${first.test}  ${test}${Option.match(first.line, { onNone: () => "", onSome: (line) => `:${line}` })}`,
            Report.excerpt(14)(first.error),
          ]),
      ...(others.length === 0
        ? []
        : [
            `  then also: ${Arr.join(
              Arr.map(others, (failure) => failure.test),
              "; ",
            )}`,
          ]),
      ...(result.left.length === 0 ? [] : [`  left behind: ${Arr.join(result.left, ", ")}`]),
      `  ${known}`,
      `  computer: ${computer}`,
      ...Arr.map(kernel, (line) => `  kernel: ${line}`),
      ...(containers.length === 0
        ? []
        : [`  containers meanwhile, of any test: ${Arr.join(containers, "; ")}`]),
      `  log: ${result.log}`,
      `  containers' logs: ${evidence.logs}`,
      `  again, in this order of its tests: bun run verify --times 5 --seed ${seed} ${test}`,
    ];
    yield* Console.log(`\n${Arr.join(lines, "\n")}\n`);
  });

  const failed: Array<{
    readonly plan: (typeof planned)[number];
    readonly result: Run.Result;
    readonly seed: number;
  }> = [];
  yield* Effect.forEach(
    Arr.flatMap(Arr.range(1, options.times), (round) =>
      Arr.map(toRun, (plan) => ({
        plan,
        attempt: options.times === 1 ? "" : `-${round}`,
        seed: seedOf(plan, round),
      })),
    ),
    ({ plan, attempt, seed }) =>
      Effect.gen(function* () {
        const result = yield* run(plan, { attempt, seed });
        yield* remember(plan, result);
        if (result.passed) {
          yield* Console.log(`passed ${seconds(result.to - result.from)}  ${plan.test}`);
        } else {
          failed.push({ plan, result, seed });
          yield* explain(plan, result, seed);
        }
      }),
    { concurrency: "unbounded", discard: true },
  );

  // Red stays red. Running a failure again, alone, only tells which kind it is.
  if (options.times === 1) {
    for (const { plan, result, seed } of Arr.filter(failed, ({ plan: { pass } }) =>
      Option.isNone(pass),
    )) {
      const rerun = yield* run(plan, { attempt: "-again", seed });
      const [before, now] = [firstFailure(result), firstFailure(rerun)];
      const same =
        !rerun.passed && before.test === now.test && headline(before.error) === headline(now.error);
      const several = Option.exists(rerun.outcome, (outcome) => outcome.tests > 1);
      if (same && several && (yield* run(plan, { attempt: "-as-written" })).passed) {
        yield* Console.log(
          `ORDER: ${plan.test} fails again when run alone, but passes with its tests in the order they are written: one needs what another did, or is hurt by it`,
        );
        continue;
      }
      yield* Console.log(
        rerun.passed
          ? `NOT DETERMINISTIC: ${plan.test} failed, then passed alone with the same inputs. Something it does depends on time, load or other tests`
          : same
            ? `${plan.test} fails again when run alone, in the same way`
            : `NOT DETERMINISTIC: ${plan.test} fails again when run alone, but in another way:\n  ${now.test}\n${Report.excerpt(14)(now.error)}\n  log: ${rerun.log}`,
      );
    }
  }
  const total = toRun.length * options.times;
  const ended = yield* Clock.currentTimeMillis;
  yield* Console.log(
    `${total - failed.length} of ${total} passed in ${seconds(ended - started)}; logs in ${directory}`,
  );
  const kept = yield* fs.readDirectory(runs);
  // Their names begin with when they started. A younger one may still be running.
  const yesterday = Str.replaceAll(/[ :]/g, "-")(day(ended - Duration.toMillis("1 day")));
  const old = Arr.filter(
    Arr.dropRight(Arr.sort(kept, Order.String), keptRuns),
    (entry) => entry < yesterday,
  );
  yield* Effect.forEach(
    old,
    (entry) => fs.remove(path.join(runs, entry), { recursive: true, force: true }),
    { concurrency: 1, discard: true },
  );
  return failed.length === 0;
}, Effect.scoped);

const command = Command.make(
  "verify",
  {
    named: Argument.String("files").pipe(
      Argument.withDescription("Only test files whose path has one of these in it"),
      Argument.variadic(),
    ),
    all: Flag.Boolean("all").pipe(
      Flag.withDescription("Also run what passed before with the same inputs"),
      Flag.withDefault(false),
    ),
    times: Flag.Int("times").pipe(
      Flag.withDescription("Run each this many times, to find what passes only sometimes"),
      Flag.withDefault(1),
    ),
    loaded: Flag.Boolean("loaded").pipe(
      Flag.withDescription("Keep every CPU busy meanwhile"),
      Flag.withDefault(false),
    ),
    seed: Flag.Int("seed").pipe(
      Flag.withDescription("Run each file's tests in the order a failure's report names"),
      Flag.optional,
    ),
    keep: Flag.Boolean("keep").pipe(
      Flag.withDescription("Leave the fixtures up afterwards; the next run removes them"),
      Flag.withDefault(false),
    ),
  },
  (options) =>
    verify(options).pipe(
      Effect.catchTag("NotTested", ({ message }) =>
        Effect.as(Console.error(`Not tested: ${message}`), undefined),
      ),
      Effect.tap((passed) =>
        Effect.sync(() => {
          process.exitCode = passed === undefined ? 2 : passed ? 0 : 1;
        }),
      ),
    ),
);

if (import.meta.main) {
  BunRuntime.runMain(
    Command.run(command, { version: "1" }).pipe(Effect.provide(BunServices.layer)),
  );
}
