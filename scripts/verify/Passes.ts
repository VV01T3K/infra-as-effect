// The passes on record, shared by this user's checkouts: a test file whose inputs (./Inputs.ts) have passed needs no
// other run. Only a sandboxed run writes one, and the sandbox can't reach this directory.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- path arithmetic in pure functions, which have no services.
import * as path from "node:path";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import type { Inputs } from "./Inputs.ts";
import { cache } from "./Slots.ts";

const Pass = Schema.fromJsonString(
  Schema.Struct({
    key: Schema.String,
    /** When it passed, in milliseconds since 1970, and how long it took. */
    at: Schema.Finite,
    milliseconds: Schema.Finite,
    files: Schema.Record(Schema.String, Schema.String),
  }),
);
export type Pass = typeof Pass.Type;

/**
 * How long a pass stands for the run it saves. What inputs can't show still moves: the packages guests install, the
 * dates certificates are checked against.
 */
export const standsFor = Duration.days(7);

const directory = path.join(cache, "passes");
const byKey = (key: string) => path.join(directory, `${key}.json`);
const latest = (test: string) =>
  path.join(directory, `latest-${Str.replaceAll("/", "-")(test)}.json`);

const read = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(file);
  return yield* Schema.decodeEffect(Pass)(text);
}, Effect.option);

/** The pass of `key`, while it stands. */
export const of = Effect.fnUntraced(function* (key: string) {
  const now = yield* Clock.currentTimeMillis;
  const pass = yield* read(byKey(key));
  return Option.filter(pass, ({ at }) => now - at < Duration.toMillis(standsFor));
});

/** The last pass of the test file `test`, whatever its inputs were. */
export const last = (test: string) => read(latest(test));

/** Records that `test` passed on `inputs`. */
export const add = Effect.fn("Passes.add")(function* (
  test: string,
  inputs: Inputs,
  milliseconds: number,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(directory, { recursive: true });
  const at = yield* Clock.currentTimeMillis;
  const text = yield* Schema.encodeEffect(Pass)({ ...inputs, at, milliseconds });
  for (const file of [byKey(inputs.key), latest(test)]) {
    // Whole or not at all: another checkout may be reading it.
    const partial = `${file}.${process.pid}`;
    yield* fs.writeFileString(partial, text);
    yield* fs.rename(partial, file);
  }
});

/** Forgets the pass of `key`: the same inputs have failed. */
export const forget = Effect.fnUntraced(function* (key: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.remove(byKey(key), { force: true });
});

/** Removes the passes that no longer stand. */
export const sweep = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const now = yield* Clock.currentTimeMillis;
  yield* fs.makeDirectory(directory, { recursive: true });
  for (const file of yield* fs.readDirectory(directory)) {
    // Neither the last passes, nor one another run is just writing.
    if (Str.startsWith("latest-")(file) || !Str.endsWith(".json")(file)) continue;
    const pass = yield* read(path.join(directory, file));
    if (Option.isSome(pass) && now - pass.value.at < Duration.toMillis(standsFor)) continue;
    yield* fs.remove(path.join(directory, file), { force: true });
  }
});
