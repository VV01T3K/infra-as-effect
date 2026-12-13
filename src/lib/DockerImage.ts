// Content-addressed Docker image builds shared across parallel workers and checkouts on one engine.
import * as os from "node:os";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Order from "effect/Order";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Record from "effect/Record";
import * as Str from "effect/String";
import * as Owner from "./Owner.ts";
import * as Process from "./Process.ts";

export interface BuildOnceOptions {
  /** Repository suffix under `iae-cache/<name>:<hash>`. */
  readonly name: string;
  /** Build context directory whose files determine the cache key. */
  readonly directory: string;
  /** `--build-arg` pairs included in the cache key. */
  readonly buildArgs?: Readonly<Record<string, string>>;
}

const textEncoder = new TextEncoder();

const updateString = (hasher: Bun.CryptoHasher, value: string) => {
  const bytes = textEncoder.encode(value);
  hasher.update(`${bytes.byteLength}:`);
  hasher.update(bytes);
  hasher.update(";");
};

const updateBytes = (hasher: Bun.CryptoHasher, bytes: Uint8Array) => {
  hasher.update(`${bytes.byteLength}:`);
  hasher.update(bytes);
  hasher.update(";");
};

const walkDirectory = (
  hasher: Bun.CryptoHasher,
  sourceRoot: string,
  snapshotRoot: string | undefined,
  relative: string,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const current = relative === "" ? sourceRoot : path.join(sourceRoot, relative);
    const rawEntries = yield* fs.readDirectory(current);
    const entries = Arr.sort(rawEntries, Order.String);
    for (const entry of entries) {
      const nextRel = relative === "" ? entry : `${relative}/${entry}`;
      const full = path.join(current, entry);
      const destination = snapshotRoot === undefined ? undefined : path.join(snapshotRoot, nextRel);
      const info = yield* fs.lstat(full);
      if (info.type === "Directory") {
        const mode = info.mode & 0o7777;
        if (destination !== undefined) yield* fs.makeDirectory(destination, { recursive: true });
        hasher.update("D:");
        updateString(hasher, nextRel);
        updateString(hasher, mode.toString(8));
        yield* walkDirectory(hasher, sourceRoot, snapshotRoot, nextRel);
        // Apply directory mode after populating children so restrictive modes (e.g. 0500/0700) don't block writes.
        if (destination !== undefined) yield* fs.chmod(destination, mode);
      } else if (info.type === "SymbolicLink") {
        const target = yield* fs.readLink(full);
        if (destination !== undefined) yield* fs.symlink(target, destination);
        hasher.update("L:");
        updateString(hasher, nextRel);
        updateString(hasher, target);
      } else {
        const mode = info.mode & 0o7777;
        const content = yield* fs.readFile(full);
        if (destination !== undefined) {
          yield* fs.writeFile(destination, content);
          yield* fs.chmod(destination, mode);
        }
        hasher.update("F:");
        updateString(hasher, nextRel);
        updateString(hasher, mode.toString(8));
        updateBytes(hasher, content);
      }
    }
  });

const finishHash = (hasher: Bun.CryptoHasher, buildArgs: Readonly<Record<string, string>>) => {
  for (const key of Arr.sort(Record.keys(buildArgs), Order.String)) {
    hasher.update("A:");
    updateString(hasher, key);
    updateString(hasher, buildArgs[key] ?? "");
  }
  return Str.slice(0, 16)(hasher.digest("hex"));
};

const contentHash = Effect.fnUntraced(function* (
  directory: string,
  buildArgs: Readonly<Record<string, string>>,
) {
  const hasher = new Bun.CryptoHasher("sha256");
  yield* walkDirectory(hasher, directory, undefined, "");
  return finishHash(hasher, buildArgs);
});

const snapshotAndHash = Effect.fnUntraced(function* (
  directory: string,
  snapshot: string,
  buildArgs: Readonly<Record<string, string>>,
) {
  const hasher = new Bun.CryptoHasher("sha256");
  yield* walkDirectory(hasher, directory, snapshot, "");
  return finishHash(hasher, buildArgs);
});

const lockedBuildScript =
  'docker image inspect --format "{{.Id}}" "$1" 2>/dev/null || { tag=$1; shift; docker build --quiet --tag "$tag" "$@"; }';

/**
 * Builds an inline `Dockerfile` once per content hash across parallel workers and returns its image ID.
 */
export const buildInlineOnce = Effect.fn("DockerImage.buildInlineOnce")(function* (options: {
  readonly name: string;
  readonly dockerfile: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hash = Str.slice(
    0,
    16,
  )(new Bun.CryptoHasher("sha256").update(options.dockerfile).digest("hex"));
  const tag = `iae-cache/${options.name}:${hash}`;

  const found = yield* Process.exec("docker", ["image", "inspect", "--format", "{{.Id}}", tag]);
  const existing = Str.trim(found.stdout);
  if (found.exitCode === 0 && existing !== "") return existing;

  const lockDirectory = path.join(os.tmpdir(), "iae-build-locks");
  yield* fs.makeDirectory(lockDirectory, { recursive: true });
  const lockFile = path.join(lockDirectory, `${options.name}-${hash}.lock`);
  const built = yield* Process.run(
    "flock",
    [lockFile, "sh", "-ec", lockedBuildScript, "_", tag, "-"],
    { stdin: options.dockerfile },
  );
  return Str.trim(built);
});

/** Pulls a digest-pinned image only when it is not already present in this computer's Docker. */
export const ensurePulled = Effect.fn("DockerImage.ensurePulled")(function* (reference: string) {
  const found = yield* Process.exec("docker", [
    "image",
    "inspect",
    "--format",
    "{{.Id}}",
    reference,
  ]);
  if (found.exitCode === 0 && Str.trim(found.stdout) !== "") return Str.trim(found.stdout);
  yield* Process.run("docker", ["pull", "--quiet", reference]);
  const pulled = yield* Process.run("docker", [
    "image",
    "inspect",
    "--format",
    "{{.Id}}",
    reference,
  ]);
  return Str.trim(pulled);
});

/**
 * Builds `options.directory` once per content hash across parallel workers and returns its image ID.
 * Cached hits skip BuildKit with a single `docker image inspect`; misses copy and hash the context
 * into a private temporary directory in one pass so concurrent edits cannot publish an edited build
 * under a stale hash, then serialize on a lock file so concurrent workers build once and share the ID.
 */
export const buildOnce = Effect.fn("DockerImage.buildOnce")(function* (options: BuildOnceOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const buildArgs = options.buildArgs ?? {};
  const fastHash = yield* contentHash(options.directory, buildArgs);
  const fastTag = `iae-cache/${options.name}:${fastHash}`;

  const found = yield* Process.exec("docker", ["image", "inspect", "--format", "{{.Id}}", fastTag]);
  const existing = Str.trim(found.stdout);
  if (found.exitCode === 0 && existing !== "") return existing;

  // On a miss, snapshot and hash the exact bytes/modes/symlinks in one pass, then build from the
  // immutable snapshot so a concurrent edit in `options.directory` can never poison a cache key.
  const snapshot = yield* fs.makeTempDirectoryScoped({
    prefix: yield* Owner.prefix("iae-build-ctx"),
  });
  const hash = yield* snapshotAndHash(options.directory, snapshot, buildArgs);
  const tag = `iae-cache/${options.name}:${hash}`;

  const lockDirectory = path.join(os.tmpdir(), "iae-build-locks");
  yield* fs.makeDirectory(lockDirectory, { recursive: true });
  const lockFile = path.join(lockDirectory, `${options.name}-${hash}.lock`);
  const sortedKeys = Arr.sort(Record.keys(buildArgs), Order.String);
  const argFlags = Arr.flatMap(sortedKeys, (key: string) => [
    "--build-arg",
    `${key}=${buildArgs[key] ?? ""}`,
  ]);
  const built = yield* Process.run("flock", [
    lockFile,
    "sh",
    "-ec",
    lockedBuildScript,
    "_",
    tag,
    ...argFlags,
    snapshot,
  ]);
  return Str.trim(built);
}, Effect.scoped);
