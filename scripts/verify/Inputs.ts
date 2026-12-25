// What decides a test file's result, as one key: the files it can reach, the installed packages, and the programs and
// engine it runs on. A file it reads that isn't found here is missing in its sandbox (./Sandbox.ts), so the test fails
// instead of passing on an input nobody tracks.
import * as os from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- path arithmetic in pure functions, which have no services.
import * as path from "node:path";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Str from "effect/String";
import * as Process from "../../src/lib/Process.ts";

/** Each file of the checkout Git doesn't ignore, as it was when read. */
export type Checkout = Readonly<
  Record<
    string,
    {
      /** Of its mode and content. */
      readonly hash: string;
      readonly mode: number;
      readonly content: Uint8Array;
      /** The text of a TypeScript file, else empty. */
      readonly source: string;
    }
  >
>;

/** A test file's inputs in the checkout: each path and its content's hash. */
export type Files = Readonly<Record<string, string>>;

export interface Inputs {
  /** The same key, the same result. */
  readonly key: string;
  readonly files: Files;
}

/** One hash of `parts`, each with its length, so that no two lists run together to the same bytes. */
export const sha256 = (parts: ReadonlyArray<string | Uint8Array>) => {
  const hasher = new Bun.CryptoHasher("sha256");
  for (const part of parts) {
    hasher.update(`${Buffer.byteLength(part)}:`);
    hasher.update(part);
  }
  return hasher.digest("hex");
};

/** What decides every test file's result: what Bun reads from the checkout, and the runner. */
const always = ["bunfig.toml", "tsconfig.json", "package.json", "scripts/verify.ts"];

const transpiler = new Bun.Transpiler({ loader: "ts" });

/**
 * The paths `source` names relative to its own file: imports, `new URL("…", import.meta.url)` and
 * `${import.meta.dir}/…`. A path that goes on with a value (`…/workflows/${name}.yml`) counts as its directory.
 */
export const references = (source: string): ReadonlyArray<string> => [
  ...Arr.filter(
    Arr.map(transpiler.scanImports(source), (found) => found.path),
    Str.startsWith("."),
  ),
  ...Arr.map(
    [...Str.matchAll(/new URL\(\s*"(\.[^"]*)",\s*import\.meta\.url/g)(source)],
    ([, named = ""]) => named,
  ),
  ...Arr.map(
    [...Str.matchAll(/\$\{import\.meta\.dir\}\/([^`"$]*)(\$?)/g)(source)],
    ([, named = "", goesOn]) => (goesOn === "" ? named : path.dirname(`${named}_`)),
  ),
];

/** Reads the checkout at `root`: what Git tracks and what it would add. */
export const checkout = Effect.fn("Inputs.checkout")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const listed = yield* Process.run("git", [
    "-C",
    root,
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
  ]);
  const files = Arr.dedupe(Arr.filter(Str.split(listed, "\0"), Str.isNonEmpty));
  const read = yield* Effect.forEach(
    files,
    (file) =>
      Effect.gen(function* () {
        const full = path.join(root, file);
        const info = yield* fs.stat(full);
        // Another checkout inside this one, or a link to a directory: Git doesn't look into them, nor do the tests.
        if (info.type !== "File") return Option.none();
        const content = yield* fs.readFile(full);
        const mode = info.mode & 0o777;
        const hash = sha256([mode.toString(8), content]);
        const source = Str.endsWith(".ts")(file) ? new TextDecoder().decode(content) : "";
        return Option.some([file, { hash, mode, content, source }] as const);
      }).pipe(
        // Deleted, not yet committed.
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
      ),
    { concurrency: "unbounded" },
  );
  return Record.fromEntries(Arr.getSomes(read)) satisfies Checkout;
});

/** Writes `from` to a directory in `within`, for the enclosing scope: what runs is what was hashed, whatever is edited meanwhile. */
export const copy = Effect.fn("Inputs.copy")(function* (from: Checkout, within: string) {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ directory: within, prefix: "checkout-" });
  yield* Effect.forEach(
    Record.toEntries(from),
    ([file, { content, mode }]) =>
      Effect.gen(function* () {
        const to = path.join(directory, file);
        yield* fs.makeDirectory(path.dirname(to), { recursive: true });
        yield* fs.writeFile(to, content);
        yield* fs.chmod(to, mode);
      }),
    { concurrency: 64, discard: true },
  );
  return directory;
});

/** The files `test` reaches in `from`: what it names, and what those name. The checkout's own root is no input. */
export const reached = ({
  checkout: from,
  test,
}: {
  readonly checkout: Checkout;
  readonly test: string;
}): Files => {
  const names = Record.keys(from);
  const found: Record<string, string> = {};
  const queue = [test, ...always];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    const entry = from[file];
    if (entry === undefined || found[file] !== undefined) continue;
    found[file] = entry.hash;
    for (const named of references(entry.source)) {
      const target = path.join(path.dirname(file), named, ".");
      queue.push(target, ...Arr.filter(names, Str.startsWith(`${target}/`)));
    }
  }
  return found;
};

/**
 * The installed packages' code, by content: a package edited by hand or left by another lockfile counts, too. Types
 * don't run.
 */
const installed = (root: string) =>
  Effect.sync(() => {
    const directory = path.join(root, "node_modules");
    const glob = new Bun.Glob("**/*.{js,mjs,cjs,ts,tsx,json,node,wasm}");
    const files = Arr.sort(
      Arr.filter(
        [...glob.scanSync({ cwd: directory, dot: true })],
        (file) => !/\.d\.[cm]?ts$/.test(file),
      ),
      Order.String,
    );
    return { directory, files };
  }).pipe(
    Effect.flatMap(({ directory, files }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const hashes = yield* Effect.forEach(
          files,
          (file) =>
            Effect.map(fs.readFile(path.join(directory, file)), (content) => Bun.hash(content)),
          { concurrency: 64 },
        );
        return sha256(Arr.zipWith(files, hashes, (file, hash) => `${file}=${hash}`));
      }),
    ),
  );

/** What a test runs on besides the checkout: the packages, Bun, the kernel, Docker's engine and the host's programs. */
export const platform = Effect.fn("Inputs.platform")(function* (root: string) {
  const [packages, engine, ssh] = yield* Effect.all(
    [
      installed(root),
      Process.run("docker", ["version", "--format", "{{.Client.Version}} {{.Server.Version}}"]),
      Process.exec("ssh", ["-V"]),
    ],
    { concurrency: "unbounded" },
  );
  return sha256([packages, Bun.version, os.release(), os.arch(), engine, ssh.stderr]);
});

/** The inputs `files` make on `platform`. */
export const inputs = ({
  platform: on,
  files,
}: {
  readonly platform: string;
  readonly files: Files;
}): Inputs => {
  const paths = Arr.sort(Record.keys(files), Order.String);
  return { key: sha256([on, ...Arr.flatMap(paths, (file) => [file, files[file] ?? ""])]), files };
};
