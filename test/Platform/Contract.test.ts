// What a public repository gets from this one must not lead into the lab's code: the contract, and what it imports,
// stay within src/Platform/Contract.ts and the state store (src/lib/State).
import { expect } from "bun:test";
import * as Test from "@alchemy.run/test/Bun";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Order from "effect/Order";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { isLocal, Outputs } from "../../src/Platform/Contract.ts";
import { root } from "../fixtures/Stack.ts";

const { test } = Test.make({ providers: Layer.empty });

const transpiler = new Bun.Transpiler({ loader: "ts" });

/** Every file of this repository that `entry` imports, itself included, following relative imports. */
const reachable = Effect.fnUntraced(function* (entry: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const seen = new Set<string>();
  const visit = (file: string): Effect.Effect<void, PlatformError.PlatformError> =>
    seen.has(file)
      ? Effect.void
      : Effect.gen(function* () {
          seen.add(file);
          const source = yield* fs.readFileString(file);
          const relatives = Arr.filter(
            Arr.map(transpiler.scanImports(source), (found) => found.path),
            Str.startsWith("."),
          );
          yield* Effect.forEach(relatives, (to) => visit(path.resolve(path.dirname(file), to)), {
            concurrency: 1,
            discard: true,
          });
        });
  yield* visit(path.resolve(root, entry));
  return Arr.sort(
    Arr.map([...seen], (file) => path.relative(root, file)),
    Order.String,
  );
});

/** Files outside what a public repository may get: the contract, the state store, and `also`. */
const outside = (files: ReadonlyArray<string>, also: ReadonlyArray<string> = []) =>
  Arr.filter(
    files,
    (file) =>
      file !== "src/Platform/Contract.ts" &&
      !Str.startsWith("src/lib/State/")(file) &&
      !Arr.contains(also, file),
  );

test(
  "the contract imports nothing of the lab",
  Effect.gen(function* () {
    const files = yield* reachable("src/Platform/Contract.ts");
    expect(outside(files)).toEqual([]);
  }),
);

test(
  "the stand-in public app imports only packages and the contract",
  Effect.gen(function* () {
    const app = "test/Platform/app/alchemy.run.ts";
    const files = yield* reachable(app);
    expect(outside(files, [app])).toEqual([]);
  }),
);

test(
  "only local, dev and a named dev_<user> stage run without a Platform",
  Effect.sync(() => {
    expect(Arr.filter(["local", "dev", "dev_ada", "dev_", "prod", "devx"], isLocal)).toEqual([
      "local",
      "dev",
      "dev_ada",
    ]);
  }),
);

/** A Platform record as the Platform stack writes it, with `docker` as its endpoint. */
const platformRecord = (docker: string) => ({
  docker,
  network: "apps",
  domain: "example.test",
  scheme: "https",
  router: {},
  secrets: { address: "https://bao.example.test:8200", path: "kv/data/apps" },
});

test(
  "a Platform record with a blank Docker endpoint is refused",
  Effect.sync(() => {
    const valid = Schema.is(Outputs);
    expect(
      Arr.map(["", "  ", "host=ssh://deploy@engine"], (docker) => valid(platformRecord(docker))),
    ).toEqual([false, false, true]);
  }),
);
