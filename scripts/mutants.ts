// `bun run mutants [words]`: whether the tests catch the faults of test/mutants.ts, or only those with one of the words.
// Like a test file, a mutant that was caught needs no other run until its inputs change.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- path arithmetic in pure functions, which have no services.
import * as path from "node:path";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Arr from "effect/Array";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { type Mutant, mutants } from "../test/mutants.ts";
import * as Inputs from "./verify/Inputs.ts";
import * as Lanes from "./verify/Lanes.ts";
import * as Passes from "./verify/Passes.ts";
import * as Run from "./verify/Run.ts";
import * as Sandbox from "./verify/Sandbox.ts";
import * as Slots from "./verify/Slots.ts";

/** A line of test/mutants.ts that no longer fits the code. */
class StaleMutant extends Schema.TaggedError<StaleMutant, { readonly brand: unique symbol }>()(
  "StaleMutant",
  { message: Schema.String },
) {}

const root = process.cwd();

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  yield* Sandbox.prepare();
  yield* Lanes.sweep;
  const words = process.argv.slice(2);
  const chosen = Arr.filter(
    mutants,
    ({ fault, file, test }) =>
      words.length === 0 ||
      Arr.some(words, (word) => Str.includes(word)(`${fault} ${file} ${test}`)),
  );
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "iae-mutants-" });
  const [checkout, platform] = yield* Effect.all([Inputs.checkout(root), Inputs.platform(root)], {
    concurrency: "unbounded",
  });
  const copy = yield* Inputs.copy(checkout, directory);
  const run = yield* Run.runner({ root, copy });

  /** Whether `mutant` is caught by the test it names, and by nothing before it. */
  const tryOut = Effect.fnUntraced(function* (mutant: Mutant, index: number) {
    const files = Inputs.reached({ checkout, test: mutant.test });
    const source = checkout[mutant.file]?.source ?? "";
    if (files[mutant.file] === undefined || Str.split(source, mutant.find).length !== 2) {
      return yield* StaleMutant.make({
        message: `"${mutant.fault}": ${mutant.test} doesn't reach ${mutant.file}, or the text to change isn't there exactly once`,
      });
    }
    const content = Arr.join(Str.split(source, mutant.find), mutant.replace);
    const inputs = Inputs.inputs({
      platform: `${platform} mutant caught by ${mutant.caughtBy}`,
      files: { ...files, [mutant.file]: Inputs.sha256([content]) },
    });
    const known = yield* Passes.of(inputs.key);
    if (Option.isSome(known)) return true;
    const changed = path.join(directory, `${index}.ts`);
    const log = path.join(Slots.cache, "mutants", `${index}.log`);
    yield* fs.makeDirectory(path.dirname(log), { recursive: true });
    yield* fs.writeFileString(changed, content);
    const result = yield* run({
      test: mutant.test,
      files,
      log,
      only: mutant.caughtBy,
      replaced: { [mutant.file]: changed },
    });
    const failures = Option.match(result.outcome, {
      onNone: () => [],
      onSome: (outcome) => Arr.map(outcome.failures, ({ test }) => test),
    });
    const caught = Option.exists(Arr.head(failures), Str.includes(mutant.caughtBy));
    if (caught) yield* Passes.add(`mutant ${mutant.fault}`, inputs, result.to - result.from);
    yield* Console.log(
      caught
        ? `caught    ${mutant.fault}`
        : `${result.passed ? "SURVIVED " : "UNCLEAR  "} ${mutant.fault}\n  ${mutant.file}, against "${mutant.caughtBy}" in ${mutant.test}${result.passed ? "" : `: something else failed (${failures[0] ?? "no test ran"})`}\n  log: ${log}`,
    );
    return caught;
  });

  const caught = yield* Effect.forEach(chosen, tryOut, { concurrency: "unbounded" });
  const missed = Arr.filter(caught, (is) => !is).length;
  yield* Console.log(`${caught.length - missed} of ${caught.length} faults caught`);
  process.exitCode = missed === 0 ? 0 : 1;
}).pipe(Effect.scoped);

if (import.meta.main) BunRuntime.runMain(program.pipe(Effect.provide(BunServices.layer)));
