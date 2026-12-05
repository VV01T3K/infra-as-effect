// Who made what a run leaves on this computer: every stage container, network and temporary directory names the
// process that made it. A run that is killed (Ctrl-C ends `bun test` without its finalizers; SIGKILL ends anything)
// leaves them behind, and the next one to start a stage removes those whose process is gone. A process is its pid
// and its start time (Linux's /proc), so a pid used again names another process. A Docker engine can serve other
// computers too: a label also names this computer (/etc/machine-id), and the sweep removes only this computer's.
import * as os from "node:os";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Str from "effect/String";
import * as Process from "./Process.ts";

/** The label on every container and network a run makes, with {@link labelValue} as value. */
export const label = "infra-as-effect.owner";

/** `p<pid>s<start time>`, as it appears in labels and directory names. */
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
export const token = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const stat = yield* fs.readFileString("/proc/self/stat");
  return `p${process.pid}s${parseStartTime(stat)}`;
});

/** This computer's id. */
const machineId = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const id = yield* fs.readFileString("/etc/machine-id");
  return Str.trim(id);
});

/** The value of {@link label}: `<machine id>/<token>`. */
export const labelValue = Effect.gen(function* () {
  const machine = yield* machineId;
  const own = yield* token;
  return `${machine}/${own}`;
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

/** Whether a container or network is still there. Only Docker's own not-found answer says it is gone. */
const exists = (kind: "container" | "network", id: string) => {
  const args = [kind, "inspect", "--format", "{{.Id}}", id];
  return Process.exec("docker", args).pipe(
    Effect.flatMap((found) =>
      found.exitCode === 0
        ? Effect.succeed(true)
        : Str.includes(
              kind === "container" ? `No such container: ${id}` : `network ${id} not found`,
            )(found.stderr)
          ? Effect.succeed(false)
          : Effect.fail(
              Process.CommandError.make({
                command: Arr.join(["docker", ...args], " "),
                exitCode: found.exitCode,
                stderr: found.stderr,
              }),
            ),
    ),
  );
};

/**
 * Removes a container or network another run may be removing too: gone either way is done. Docker refuses to remove
 * a container another run is removing at this moment; that one is done once the other removal ends.
 */
const removeDocker = (kind: "container" | "network", id: string) => {
  const args = kind === "container" ? ["rm", "--force", "--volumes", id] : ["network", "rm", id];
  return Process.exec("docker", args).pipe(
    Effect.flatMap((removed) => {
      if (removed.exitCode === 0) return Effect.void;
      const another = Str.includes("is already in progress")(removed.stderr);
      return exists(kind, id).pipe(
        Effect.repeat({
          while: (still) => still && another,
          schedule: Schedule.spaced("200 millis").pipe(Schedule.upTo({ duration: "2 minutes" })),
        }),
        Effect.flatMap((still) =>
          still
            ? Effect.fail(
                Process.CommandError.make({
                  command: Arr.join(["docker", ...args], " "),
                  exitCode: removed.exitCode,
                  stderr: removed.stderr,
                }),
              )
            : Effect.void,
        ),
      );
    }),
  );
};

/** This computer's containers or networks with the label whose process is gone. */
const orphaned = Effect.fnUntraced(function* (kind: "container" | "network") {
  const machine = yield* machineId;
  const list = kind === "container" ? ["ps", "--all"] : ["network", "ls"];
  const listed = yield* Process.run("docker", [
    ...list,
    "--filter",
    `label=${label}`,
    "--format",
    `{{.ID}} {{.Label "${label}"}}`,
  ]);
  const rows = Arr.filterMap(Str.split(Str.trim(listed), "\n"), (line) => {
    const [id, value = ""] = Str.split(line, " ");
    return id === "" || !Str.startsWith(`${machine}/`)(value)
      ? Result.failVoid
      : Result.succeed({ id, owner: Str.slice(machine.length + 1)(value) });
  });
  const dead = yield* Effect.filter(rows, (row) => Effect.map(alive(row.owner), (up) => !up));
  return Arr.map(dead, (row) => row.id);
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

/**
 * Removes what runs whose process is gone left on this computer: containers (with their anonymous volumes), then
 * networks, then temporary directories.
 */
export const sweep = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Networks are listed first: a run that ends between the two lists then leaves a network that is not removed
  // yet, never one whose containers are still there.
  const networks = yield* orphaned("network");
  const containers = yield* orphaned("container");
  yield* Effect.forEach(containers, (id) => removeDocker("container", id), {
    concurrency: "unbounded",
    discard: true,
  });
  yield* Effect.forEach(networks, (id) => removeDocker("network", id), {
    concurrency: "unbounded",
    discard: true,
  });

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
