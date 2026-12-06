// Temporary directories name the process that made them (pid and start time), so the next run removes what a killed
// one left. Containers and networks of test fixtures are in Alchemy state instead (test/fixtures/Stack.ts).
import * as os from "node:os";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Str from "effect/String";
import * as Process from "./Process.ts";

/** `p<pid>s<start time>`, as it appears in directory names. */
const tokenPattern = /p(\d+)s(\d+)/;

/** When a process started, in clock ticks since boot, from its `/proc/<pid>/stat`. */
const parseStartTime = (stat: string) =>
  // `pid (comm) state …`: comm may hold spaces and parentheses. Field 22 is the 20th after it.
  Str.lastIndexOf(stat, ")").pipe(
    Option.flatMap((end) => Arr.get(Str.split(Str.trim(Str.slice(stat, end + 1)), " "), 19)),
    Option.getOrElse(() => ""),
  );

/** When process `pid` started; `undefined` if there is no such process. */
const startTime = (pid: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stat = yield* fs.readFileString(`/proc/${pid}/stat`);
    return parseStartTime(stat);
  }).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));

/** This process's token. */
const token = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const stat = yield* fs.readFileString("/proc/self/stat");
  return `p${process.pid}s${parseStartTime(stat)}`;
});

/** A temporary directory prefix for `name` that names this process: `<name>-<token>-`. */
export const prefix = (name: string) => token.pipe(Effect.map((own) => `${name}-${own}-`));

/** Whether the process a token names still runs; a value that is no token names none. */
const alive = (value: string) =>
  Effect.gen(function* () {
    const match = tokenPattern.exec(value);
    if (match === null) return false;
    const start = yield* startTime(Number(match[1]));
    return start === match[2];
  });

/** Removes a temporary directory a gone process left, after ending the SSH connections whose sockets it holds. */
const removeDirectory = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const control = path.join(directory, "control");
  const sockets = yield* fs
    .readDirectory(control)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])));
  // A master SSH connection outlives the process that opened it (ControlPersist). Its exit code says nothing
  // useful: a socket whose master already ended refuses the request, which is the state wanted.
  yield* Effect.forEach(
    sockets,
    (socket) =>
      Process.exec("ssh", [
        "-F",
        "/dev/null",
        "-o",
        `ControlPath=${path.join(control, socket)}`,
        "-O",
        "exit",
        socket,
      ]),
    { concurrency: "unbounded", discard: true },
  );
  yield* fs.remove(directory, { recursive: true, force: true });
});

/** Removes the temporary directories that runs whose process is gone left on this computer. */
export const sweep = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parents = Arr.dedupe(["/tmp", os.tmpdir()]);
  for (const parent of parents) {
    const entries = yield* fs.readDirectory(parent);
    const ours = Arr.filter(entries, (entry) =>
      /^(?:iae|infra-as-effect)-[a-z-]+-p\d+s\d+-/.test(entry),
    );
    const dead = yield* Effect.filter(ours, (entry) => Effect.map(alive(entry), (up) => !up));
    yield* Effect.forEach(dead, (entry) => removeDirectory(path.join(parent, entry)), {
      concurrency: "unbounded",
      discard: true,
    });
  }
}).pipe(Effect.withSpan("Owner.sweep"));
