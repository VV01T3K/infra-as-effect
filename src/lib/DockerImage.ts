// Content-addressed Docker image builds shared across parallel workers and checkouts on one engine.
import * as os from "node:os";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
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
  /** What else an image's content owns on this engine (a cache volume, a container), pruned with its tag. */
  readonly derived?: Derived;
}

/**
 * Resources made for an image, named by `key` of its layers (`layers`). When the image's tag is pruned,
 * `remove(key, image)` removes them, unless a kept image has the same key (two builds can share every layer); `image`
 * is the tag, still there, to also find what it made under an earlier key. `list` gives the keys of what is on the
 * engine, so that what lost its image another way (removed by hand) goes too, with `image` undefined. `remove` leaves
 * alone what a container still uses (Docker's own refusal is the guard) and what is gone already.
 */
export interface Derived {
  readonly key: (layers: string) => string;
  readonly list: Effect.Effect<
    ReadonlyArray<string>,
    Process.CommandError | PlatformError.PlatformError,
    ChildProcessSpawner.ChildProcessSpawner
  >;
  readonly remove: (
    key: string,
    image: string | undefined,
  ) => Effect.Effect<
    void,
    Process.CommandError | PlatformError.PlatformError,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
  >;
}

/** `image`'s layers, as JSON: its content, whatever its ID. */
export const layers = (image: string) =>
  Effect.map(
    Process.run("docker", ["image", "inspect", "--format", "{{json .RootFS.Layers}}", image]),
    Str.trim,
  );

/** Where builds, and what else runs share on this engine, take their locks: one place for every checkout of this user. */
export const lockDirectory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(os.homedir(), ".cache", "infra-as-effect", "locks");
  yield* fs.makeDirectory(directory, { recursive: true });
  return directory;
});

/**
 * Where each hash's last use is marked, `<name>-<hash>.used` and its mtime: shared by every checkout of this user,
 * and kept across reboots, which clear the temporary directory.
 */
const markerDirectory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(os.homedir(), ".cache", "infra-as-effect", "image-use");
  yield* fs.makeDirectory(directory, { recursive: true });
  return directory;
});

const markerFile = Effect.fnUntraced(function* (name: string, hash: string) {
  const path = yield* Path.Path;
  const directory = yield* markerDirectory;
  return path.join(directory, `${name}-${hash}.used`);
});

/** When `marker` was last touched; none when it isn't there. */
const lastUse = Effect.fnUntraced(function* (marker: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* Effect.map(fs.stat(marker), (info) => info.mtime).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(Option.none<Date>())),
  );
});

/** Marks `name`'s `hash` used now, whichever checkout uses it. */
const markUsed = Effect.fnUntraced(function* (name: string, hash: string) {
  const fs = yield* FileSystem.FileSystem;
  const marker = yield* markerFile(name, hash);
  // Opening with truncation sets the mtime, also of an existing marker.
  yield* fs.writeFile(marker, new Uint8Array());
});

/** A hash unused this long is pruned when its name's next new hash is built. */
const unusedFor = Duration.hours(24);

/** Whether no checkout has used `name`'s `hash` for `unusedFor`. A hash never marked is marked now: it counts as used. */
const isUnused = Effect.fnUntraced(function* (name: string, hash: string) {
  const now = yield* Clock.currentTimeMillis;
  const marker = yield* markerFile(name, hash);
  const used = yield* lastUse(marker);
  if (Option.isNone(used)) {
    yield* markUsed(name, hash);
    return false;
  }
  return now - used.value.getTime() >= Duration.toMillis(unusedFor);
});

/** `tag`'s layers; none once another run's prune removed it. */
const layersOf = (tag: string) =>
  Effect.map(
    Process.exec("docker", ["image", "inspect", "--format", "{{json .RootFS.Layers}}", tag]),
    (output) => (output.exitCode === 0 ? [Str.trim(output.stdout)] : []),
  );

/** The hashes `name` has a tag of. */
const tagsOf = (name: string) =>
  Effect.map(
    Process.run("docker", [
      "image",
      "ls",
      "--filter",
      `reference=iae-cache/${name}:*`,
      "--format",
      "{{.Tag}}",
    ]),
    (listed) => Arr.filter(Str.split(Str.trim(listed), "\n"), Str.isNonEmpty),
  );

/** Prunes `name`'s unused hashes (`pruneUnused`), then what `derived` made for images no tag has now (`removeOrphans`). */
const prune = Effect.fnUntraced(function* (
  name: string,
  current: string,
  derived: Derived | undefined,
) {
  // Listed before the tags: what a build makes after this has its tag already, so it is never taken for an orphan.
  const made = derived === undefined ? [] : yield* derived.list;
  yield* pruneUnused(name, current, derived);
  if (derived !== undefined) yield* removeOrphans(name, derived, made);
});

/**
 * Removes what `derived` made (`made`, listed before the tags) whose key no tag of `name` has: its image was pruned
 * already, or removed by hand. Through `derived.remove`, so not what a container still uses.
 */
const removeOrphans = Effect.fnUntraced(function* (
  name: string,
  derived: Derived,
  made: ReadonlyArray<string>,
) {
  const hashes = yield* tagsOf(name);
  const tagLayers = yield* Effect.forEach(hashes, (hash) => layersOf(`iae-cache/${name}:${hash}`), {
    concurrency: 1,
  });
  // A tag that can't be read (another run pruned it meanwhile) could own any of them: next build instead.
  if (Arr.some(tagLayers, (found) => found.length === 0)) return;
  const keys = Arr.map(Arr.flatten(tagLayers), derived.key);
  for (const key of made) {
    if (!Arr.contains(keys, key)) yield* derived.remove(key, undefined);
  }
});

/**
 * Removes the `iae-cache/<name>` tags whose hash no checkout has used for `unusedFor` (`markUsed`), and before each
 * what `derived` made for it, unless an image still kept has the same layers. A hash never marked counts as used now.
 * Only through Docker's guards: a non-forced `image rm`, which refuses an image any container uses, and
 * `derived.remove`. Also sweeps the markers of hashes with no tag (`sweepMarkers`). Runs when a build made `current`, a
 * new hash; concurrent runs of it are harmless.
 */
const pruneUnused = Effect.fnUntraced(function* (
  name: string,
  current: string,
  derived: Derived | undefined,
) {
  const hashes = yield* tagsOf(name);
  yield* sweepMarkers(name, hashes);
  const kept: Array<string> = [current];
  const unused: Array<string> = [];
  for (const hash of hashes) {
    const tag = `iae-cache/${name}:${hash}`;
    if (tag === current) continue;
    if (yield* isUnused(name, hash)) unused.push(hash);
    else kept.push(tag);
  }
  if (unused.length === 0) return;
  const keptLayers = yield* Effect.forEach(kept, layersOf, { concurrency: 1 });
  // A kept image that can't be read would leave what it shares unprotected: prune on the next build instead.
  if (Arr.some(keptLayers, (found) => found.length === 0)) return;
  const keys = Arr.map(Arr.flatten(keptLayers), (content) => derived?.key(content));
  for (const hash of unused) {
    const tag = `iae-cache/${name}:${hash}`;
    // Gone (another run pruned it) or unreadable: what it shares can't be told, as for a kept image above.
    const [content] = yield* layersOf(tag);
    if (content === undefined) return;
    const key = derived?.key(content);
    // Read again: a checkout may have used it since, while earlier hashes were removed. Then it is kept, and so is
    // what it shares with the hashes still to come.
    if (!(yield* isUnused(name, hash))) {
      keys.push(key);
      continue;
    }
    if (derived !== undefined && key !== undefined && !Arr.contains(keys, key)) {
      yield* derived.remove(key, tag);
    }
    yield* Process.exec("docker", ["image", "rm", tag]);
  }
});

/**
 * Removes `name`'s markers of hashes with no tag (pruned, removed by hand, or a build that failed) once they are
 * unused too: a build marks its hash before it tags it.
 */
const sweepMarkers = Effect.fnUntraced(function* (name: string, tagged: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const now = yield* Clock.currentTimeMillis;
  const directory = yield* markerDirectory;
  const pattern = new RegExp(`^${RegExp.escape(name)}-([0-9a-f]+)\\.used$`);
  for (const file of yield* fs.readDirectory(directory)) {
    const hash = pattern.exec(file)?.[1];
    if (hash === undefined || Arr.contains(tagged, hash)) continue;
    const marker = path.join(directory, file);
    const used = yield* lastUse(marker);
    if (Option.isSome(used) && now - used.value.getTime() >= Duration.toMillis(unusedFor)) {
      yield* fs.remove(marker, { force: true });
    }
  }
});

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

// Prints the image ID, then `built` when this call built it: only the builder prunes, not every worker that waited.
const lockedBuildScript =
  'docker image inspect --format "{{.Id}}" "$1" 2>/dev/null || { tag=$1; shift; docker build --quiet --tag "$tag" "$@"; echo built; }';

/** The locked build's image ID, pruning the name's unused hashes when this call built it. */
const afterBuild = Effect.fnUntraced(function* (
  output: string,
  name: string,
  tag: string,
  derived: Derived | undefined,
) {
  const [id, built] = Str.split(Str.trim(output), "\n");
  // What could not be pruned now is by a later build: the image asked for is there all the same.
  if (built === "built") {
    yield* prune(name, tag, derived).pipe(
      Effect.catch((error) => Effect.logWarning(`pruning old ${name} images: ${error.message}`)),
    );
  }
  return id;
});

/**
 * Builds an inline `Dockerfile` once per content hash across parallel workers and returns its image ID.
 */
export const buildInlineOnce = Effect.fn("DockerImage.buildInlineOnce")(function* (options: {
  readonly name: string;
  readonly dockerfile: string;
}) {
  const path = yield* Path.Path;
  const hash = Str.slice(
    0,
    16,
  )(new Bun.CryptoHasher("sha256").update(options.dockerfile).digest("hex"));
  const tag = `iae-cache/${options.name}:${hash}`;
  yield* markUsed(options.name, hash);

  const found = yield* Process.exec("docker", ["image", "inspect", "--format", "{{.Id}}", tag]);
  const existing = Str.trim(found.stdout);
  if (found.exitCode === 0 && existing !== "") return existing;

  const locks = yield* lockDirectory;
  const lockFile = path.join(locks, `${options.name}-${hash}.lock`);
  const built = yield* Process.run(
    "flock",
    [lockFile, "sh", "-ec", lockedBuildScript, "_", tag, "-"],
    { stdin: options.dockerfile },
  );
  return yield* afterBuild(built, options.name, tag, undefined);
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
 * under a stale hash, then serialize on a lock file so concurrent workers build once and share the ID. Every call
 * marks its hash used; the call that builds a new hash prunes the name's unused ones, and what `options.derived` made
 * for them (`prune`).
 */
export const buildOnce = Effect.fn("DockerImage.buildOnce")(function* (options: BuildOnceOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const buildArgs = options.buildArgs ?? {};
  const fastHash = yield* contentHash(options.directory, buildArgs);
  const fastTag = `iae-cache/${options.name}:${fastHash}`;
  yield* markUsed(options.name, fastHash);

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
  // The snapshot's hash differs from the first only when the directory changed meanwhile.
  if (hash !== fastHash) yield* markUsed(options.name, hash);

  const locks = yield* lockDirectory;
  const lockFile = path.join(locks, `${options.name}-${hash}.lock`);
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
  return yield* afterBuild(built, options.name, tag, options.derived);
}, Effect.scoped);
