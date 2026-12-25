// Records what a failure needs and clean-up takes away: every container's log and end, and the computer's load.
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HashMap from "effect/HashMap";
import * as Num from "effect/Number";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import * as Process from "../../src/lib/Process.ts";

const Event = Schema.fromJsonString(
  Schema.Struct({
    Action: Schema.String,
    Actor: Schema.Struct({
      ID: Schema.String,
      Attributes: Schema.Record(Schema.String, Schema.String),
    }),
    timeNano: Schema.Finite,
  }),
);

/** A container that ended by itself with an error, was out of memory, or was killed by a signal nobody sent. */
interface Ending {
  readonly at: number;
  readonly name: string;
  readonly what: string;
}

interface Sample {
  readonly at: number;
  readonly load: number;
  readonly availableGb: number;
  /** Percent of the last 10 s some task waited for a CPU, and all did for memory or a disk. */
  readonly cpu: number;
  readonly memory: number;
  readonly io: number;
}

const averageOf = (kind: "some" | "full", text: string) =>
  Number(new RegExp(`^${kind} avg10=([\\d.]+)`, "m").exec(text)?.[1] ?? 0);

const sample = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const [load, meminfo, cpu, memory, io] = yield* Effect.all(
    [
      fs.readFileString("/proc/loadavg"),
      fs.readFileString("/proc/meminfo"),
      fs.readFileString("/proc/pressure/cpu"),
      fs.readFileString("/proc/pressure/memory"),
      fs.readFileString("/proc/pressure/io"),
    ],
    { concurrency: "unbounded" },
  );
  return {
    at: yield* Clock.currentTimeMillis,
    load: Number(Str.split(load, " ")[0]),
    availableGb: Number(/MemAvailable:\s+(\d+)/.exec(meminfo)?.[1] ?? 0) / 1024 ** 2,
    cpu: averageOf("some", cpu),
    memory: averageOf("full", memory),
    io: averageOf("full", io),
  } satisfies Sample;
});

/**
 * Records into `directory` for the enclosing scope. A container's log is followed from its start, as fixtures remove
 * their containers at once when a test ends.
 */
export const record = Effect.fn("Evidence.record")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const logs = `${directory}/containers`;
  yield* fs.makeDirectory(logs, { recursive: true });
  const from = yield* Clock.currentTimeMillis;
  const endings = yield* Ref.make<ReadonlyArray<Ending>>([]);
  const samples = yield* Ref.make<ReadonlyArray<Sample>>([]);
  // Signalled containers: Docker tells of the signal it was asked to send before it tells of the end.
  const signalled = yield* Ref.make(HashMap.empty<string, true>());

  const follow = (id: string, name: string) =>
    spawner.spawn(ChildProcess.make("docker", ["logs", "--follow", "--timestamps", id])).pipe(
      Effect.flatMap((log) =>
        log.all.pipe(Stream.run(fs.sink(`${logs}/${name}.log`, { flag: "a" }))),
      ),
      Effect.scoped,
      Effect.ignore,
    );

  yield* spawner
    .streamLines(
      ChildProcess.make("docker", [
        "events",
        "--format={{json .}}",
        // Also what happens before the command listens.
        `--since=${from / 1000}`,
        "--filter=type=container",
        ...Arr.map(["start", "die", "oom", "kill"], (event) => `--filter=event=${event}`),
      ]),
    )
    .pipe(
      Stream.mapEffect((line) => Schema.decodeEffect(Event)(line)),
      Stream.runForEach(({ Action, Actor, timeNano }) => {
        const name = Actor.Attributes["name"] ?? Actor.ID;
        const ended = (what: string) =>
          Ref.update(endings, Arr.append({ at: timeNano / 1e6, name, what }));
        if (Action === "start") {
          return Effect.andThen(
            Ref.update(signalled, HashMap.remove(Actor.ID)),
            Effect.forkScoped(follow(Actor.ID, name)),
          );
        }
        if (Action === "kill") return Ref.update(signalled, HashMap.set(Actor.ID, true as const));
        if (Action === "oom") return ended("ran out of memory");
        return Ref.get(signalled).pipe(
          Effect.flatMap((sent) =>
            Actor.Attributes["exitCode"] === "0" || HashMap.has(sent, Actor.ID)
              ? Effect.void
              : ended(`exited with ${Actor.Attributes["exitCode"]}`),
          ),
        );
      }),
      Effect.forkScoped,
    );

  yield* sample.pipe(
    Effect.flatMap((taken) => Ref.update(samples, Arr.append(taken))),
    Effect.repeat(Schedule.spaced("1 second")),
    Effect.forkScoped,
  );

  /** What happened between `since` and `until`, in lines for the report. */
  const between = Effect.fnUntraced(function* (since: number, until: number) {
    const during = <A extends { readonly at: number }>(items: ReadonlyArray<A>) =>
      Arr.filter(items, ({ at }) =>
        Num.between(at, { minimum: since - 1000, maximum: until + 1000 }),
      );
    const taken = yield* Ref.get(samples).pipe(Effect.map(during));
    const ended = yield* Ref.get(endings).pipe(Effect.map(during));
    const worst = (of: (item: Sample) => number, pick: (...values: Array<number>) => number) =>
      taken.length === 0 ? "?" : pick(...Arr.map(taken, of)).toFixed(0);
    const kernel = yield* Process.exec("journalctl", [
      "--dmesg",
      "--no-pager",
      "--output=short-iso",
      "--quiet",
      `--since=@${Math.floor(since / 1000)}`,
      `--until=@${Math.ceil(until / 1000)}`,
      "--grep=out of memory|oom-kill|SYN flooding|I/O error|segfault|hung task|table overflow",
    ]).pipe(
      Effect.map(({ stdout }) => Arr.filter(Str.split(stdout, "\n"), Str.isNonEmpty)),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
    return {
      computer: `load up to ${worst((item) => item.load, Math.max)}, at least ${worst((item) => item.availableGb, Math.min)} GB free; waiting up to ${worst((item) => item.cpu, Math.max)}% for CPU, ${worst((item) => item.memory, Math.max)}% for memory, ${worst((item) => item.io, Math.max)}% for disks`,
      containers: Arr.map(ended, ({ name, what }) => `${name} ${what}`),
      kernel,
    };
  });
  return { between, logs };
});
