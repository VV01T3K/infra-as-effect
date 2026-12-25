// How much runs at once on this computer, counting every checkout: slots are lock files its runs share.
import * as os from "node:os";
import * as Arr from "effect/Array";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

/** Where slots, runs, passes and the tests' own caches are, shared by this user's checkouts. */
export const cache = `${os.homedir()}/.cache/infra-as-effect`;

export class SlotError extends Schema.TaggedError<SlotError, { readonly brand: unique symbol }>()(
  "SlotError",
  { message: Schema.String },
) {}

export interface Slots {
  readonly name: string;
  /** A file for each slot. */
  readonly locks: ReadonlyArray<string>;
}

const directory = `${cache}/slots`;

const numbered = (name: string, count: number): Slots => ({
  name,
  locks: Arr.makeBy(
    Math.max(1, Math.floor(count)),
    (index) => `${directory}/${name}-${index}.lock`,
  ),
});

/** Test files at once: a full check at eight on 16 CPUs passed every time. */
export const files = numbered("file", os.availableParallelism() / 2);

/**
 * Proxmox VE stages (test/fixtures/ProxmoxVe.ts) at once, whose VMs have 4 CPUs each (images/check-pve). A VM starved
 * of CPU holds Proxmox VE's storage lock for seconds per volume, and what waits on that lock gives up after 10 s.
 */
export const stages = numbered("stage", os.availableParallelism() / 4);

/**
 * Takes the first free lock of those given, prints `held`, and holds it until its stdin closes. While it waits it reads
 * stdin too, so it ends once the run that started it is gone. A lock it can't open or take ends it (75 is `flock`'s
 * answer for one another process holds).
 */
const one = `while :; do
  for f in "$@"; do
    exec 9>>"$f" || exit 1
    flock -n -E 75 9
    case $? in 0) echo held; exec cat >/dev/null ;; 75) ;; *) exit 1 ;; esac
  done
  exec 9>&-
  read -r -t 0.25 _
  [ $? -gt 128 ] || exit 1
done`;

/** Takes every lock given, always in the same order, so that two who want all never wait for each other. */
const every = `for f in "$@"; do
  exec {fd}>>"$f" && flock "$fd" || exit 1
done
echo held; exec cat >/dev/null`;

/** Holds one of `slots`, or all of them, for the enclosing scope, waiting until it can. */
export const hold = Effect.fn("Slots.hold")(function* (slots: Slots, take: "one" | "all" = "one") {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  yield* fs.makeDirectory(directory, { recursive: true });
  const child = yield* spawner.spawn(
    ChildProcess.make("bash", ["-c", take === "one" ? one : every, "_", ...slots.locks], {
      stdin: Stream.never,
    }),
  );
  const waiting = yield* Console.log(
    `waiting: other runs on this computer have every ${slots.name} slot${take === "all" ? " or some of them, and this needs all" : ""}`,
  ).pipe(Effect.delay("20 seconds"), Effect.forkScoped);
  const first = yield* child.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead);
  yield* Fiber.interrupt(waiting);
  if (Option.contains(first, "held")) return undefined;
  const stderr = yield* child.stderr.pipe(Stream.decodeText(), Stream.mkString);
  return yield* SlotError.make({ message: `no ${slots.name} slot: ${Str.trim(stderr)}` });
});
