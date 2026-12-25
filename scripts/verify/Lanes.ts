// What each run of a test file has to itself: an id its containers, networks and volumes carry in their names, its state,
// and its temporary directory. So two files, or two runs of one, can't take each other's names, and what a run leaves
// is known by the id.
import * as Arr from "effect/Array";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Random from "effect/Random";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Str from "effect/String";
import * as Process from "../../src/lib/Process.ts";
import * as Slots from "./Slots.ts";

export interface Lane {
  readonly id: string;
  /** Both at these paths in the sandbox, too: Docker mounts from them by their path on the host. */
  readonly state: string;
  readonly temporary: string;
}

const directory = `${Slots.cache}/lanes`;
const lockOf = (id: string) => `${directory}/${id}.lock`;

const lane = (id: string): Lane => ({
  id,
  state: `${directory}/${id}`,
  // Short: the path of a Unix socket in it may be 107 bytes long.
  temporary: `/tmp/iae-${id}`,
});

/** Of each kind what holds the next: containers hold the networks and volumes. */
const kinds = ["container", "network", "volume"] as const;

/** The names of the lane `id` on Docker's engine, of one kind. */
const names = Effect.fnUntraced(function* (kind: (typeof kinds)[number], id: string) {
  const listed = yield* Process.run("docker", [
    kind,
    "ls",
    ...(kind === "container" ? ["--all"] : []),
    `--filter=name=${id}`,
    `--format={{.${kind === "container" ? "Names" : "Name"}}}`,
  ]);
  return Arr.filter(Str.split(listed, "\n"), Str.isNonEmpty);
});

/** Whether a container of the lane `id` has ended but is still there: Docker may be about to remove it (`--rm`). */
const ending = (id: string) =>
  Process.run("docker", [
    "container",
    "ls",
    "--all",
    "--quiet",
    `--filter=name=${id}`,
    "--filter=status=exited",
    "--filter=status=removing",
    "--filter=status=dead",
  ]).pipe(Effect.map(Str.isNonEmpty));

/** Waits, 5 seconds at most, for Docker to remove the containers of the lane `id` it removes by itself. */
const settled = (id: string) =>
  ending(id).pipe(
    Effect.repeat({ while: (is) => is, times: 25, schedule: Schedule.spaced("200 millis") }),
  );

/**
 * Removes all there is of `gone`. Returns what Docker still had of it, and what couldn't be removed: then its lock
 * stays, for the next run to try again.
 */
export const clear = Effect.fn("Lanes.clear")(function* (gone: Lane) {
  const fs = yield* FileSystem.FileSystem;
  yield* settled(gone.id);
  const left: Array<string> = [];
  const stuck: Array<string> = [];
  for (const kind of kinds) {
    const there = yield* names(kind, gone.id);
    if (there.length === 0) continue;
    left.push(...Arr.map(there, (name) => `${kind} ${name}`));
    const options = kind === "container" ? ["--force", "--volumes"] : [];
    const { exitCode, stderr } = yield* Process.exec("docker", [kind, "rm", ...options, ...there]);
    if (exitCode !== 0) stuck.push(`(can't be removed: ${Str.trim(stderr)})`);
  }
  for (const path of [gone.temporary, gone.state]) {
    yield* fs
      .remove(path, { recursive: true, force: true })
      .pipe(
        Effect.catchTag("PlatformError", ({ message }) =>
          Effect.sync(() => stuck.push(`${path} (can't be removed: ${message})`)),
        ),
      );
  }
  if (stuck.length === 0) yield* fs.remove(lockOf(gone.id), { force: true });
  return { left, stuck };
});

/**
 * Held while a lane is made and while dead ones are looked for: a lane whose lock is there but not taken yet would
 * look dead.
 */
const registry = Slots.hold({ name: "lanes", locks: [`${directory}/registry`] });

/** Removes the lanes no run holds: those of runs that were killed, or told to keep theirs. */
export const sweep = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(directory, { recursive: true });
  yield* registry;
  const files = yield* fs.readDirectory(directory);
  // Only what `open` names so: the id decides what is removed.
  for (const file of Arr.filter(files, (name) => /^[0-9a-f]{8}\.lock$/.test(name))) {
    const { exitCode } = yield* Process.exec("flock", ["-n", `${directory}/${file}`, "true"]);
    if (exitCode !== 0) continue;
    const { stuck } = yield* clear(lane(Str.replace(".lock", "")(file)));
    if (stuck.length > 0) yield* Console.log(`left by an earlier run: ${Arr.join(stuck, "; ")}`);
  }
}).pipe(Effect.scoped);

/** A new lane, held for the enclosing scope. */
export const open = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const scope = yield* Effect.scope;
  const number = yield* Random.nextIntBetween(0x1000_0000, 0xffff_ffff);
  const opened = lane(number.toString(16));
  yield* registry.pipe(
    Effect.andThen(
      Slots.hold({ name: "lane", locks: [lockOf(opened.id)] }).pipe(Scope.provide(scope)),
    ),
    Effect.scoped,
  );
  yield* fs.makeDirectory(opened.state, { recursive: true });
  yield* fs.makeDirectory(opened.temporary, { mode: 0o700 });
  return opened;
});
