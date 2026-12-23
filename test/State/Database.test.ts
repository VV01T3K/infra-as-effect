// The state's database on a dev guest, reached over SSH, with deploys driven through the alchemy CLI as the live ones
// run: each command is its own process, on a stack of its own.
import { expect } from "bun:test";
import * as Test from "@alchemy.run/test/Bun";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Arr from "effect/Array";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import * as Data from "../../src/Backups/Data.ts";
import { SshClient } from "../../src/lib/Ssh/SshClient.ts";
import * as Host from "../../src/providers/Host/index.ts";
import * as State from "../../src/State/index.ts";
import { checkArgs } from "../../stacks/drift.ts";
import * as Dev from "../fixtures/DevGuests.ts";
import { eventually } from "../fixtures/Docker.ts";
import * as FixtureStack from "../fixtures/Stack.ts";

const harness = Dev.harness();
const { test, beforeAll } = Test.make({ providers: Layer.empty });

const STAGE = "test";
const entrypoint = `${import.meta.dir}/fixtures/stack.ts`;
const cli = `${import.meta.dir}/../../node_modules/alchemy/bin/cli.js`;

/** The component, as `Core` declares it. */
const component = (guest: Dev.Guest) =>
  State.StateDatabase("state", {
    host: guest.address,
    backup: Data.exempt("a test's database, removed with the test"),
  }).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "destroy"));

const fixture = beforeAll(
  Effect.gen(function* () {
    const { stage, options } = yield* harness.start({ name: "state-database", guests: 1 });
    const guest = yield* Effect.fromOption(Arr.get(stage.guests, 0));
    const stack = yield* FixtureStack.make(
      "state-database",
      Host.providers().pipe(Layer.provide(harness.ssh), Layer.orDie),
      { durable: false },
    );
    yield* stack.deploy(component(guest));
    const ssh = yield* SshClient.make(options);
    const url = yield* State.connection(guest.address).pipe(Effect.provideService(SshClient, ssh));
    return { guest, stack, url, passphrase: `passphrase-${SecureRandom.uuidV4Unsafe()}` };
  }),
  { timeout: 600_000 },
);

/** One test's stack, and the directory its commands run in. */
interface Run {
  readonly stack: string;
  readonly directory: string;
  readonly env: Record<string, string>;
}

const makeRun = Effect.fnUntraced(function* (name: string) {
  const { url, passphrase } = yield* fixture;
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "iae-state-test-" });
  const stack = `iae-state-${name}`;
  return {
    stack,
    directory,
    env: {
      STATE_DATABASE_URL: Redacted.value(url),
      ALCHEMY_STATE_PASSPHRASE: passphrase,
      FIXTURE_STACK: stack,
      FIXTURE_NOTES: "a",
      FIXTURE_SECRET: "",
      FIXTURE_HOLD: "",
      ALCHEMY_TELEMETRY_DISABLED: "1",
      DO_NOT_TRACK: "1",
    },
  } satisfies Run;
});

/** Starts `alchemy <args>` for `run`; the fiber gives its exit code and output. */
const start = Effect.fnUntraced(function* (
  run: Run,
  args: ReadonlyArray<string>,
  env: Record<string, string> = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const handle = yield* spawner.spawn(
    ChildProcess.make(process.execPath, [cli, ...args], {
      cwd: run.directory,
      env: { ...run.env, ...env },
      extendEnv: true,
    }),
  );
  const fiber = yield* Effect.forkScoped(
    Effect.all(
      [
        handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
        handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
        handle.exitCode,
      ],
      { concurrency: "unbounded" },
    ).pipe(Effect.map(([stdout, stderr, exitCode]) => ({ exitCode, output: stdout + stderr }))),
  );
  return { handle, fiber };
});

/** Runs `alchemy <args>` for `run` to its end. */
const alchemy = (run: Run, args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
  start(run, args, env).pipe(
    Effect.flatMap(({ fiber }) => Fiber.join(fiber)),
    Effect.scoped,
  );

const deployArgs = ["deploy", entrypoint, "--stage", STAGE, "--yes"];
const deploy = (run: Run, env: Record<string, string> = {}) => alchemy(run, deployArgs, env);
const plan = (run: Run, env: Record<string, string> = {}) =>
  alchemy(run, ["plan", entrypoint, "--stage", STAGE], env);

/** The command's result, as the expectation shows it: a failure shows the output. */
const outcome = (result: { readonly exitCode: number; readonly output: string }) =>
  result.exitCode === 0 ? "succeeded" : result.output;

/** A deploy that waits mid-run, holding its lock, until `go`. */
const held = Effect.fnUntraced(function* (run: Run) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hold = path.join(run.directory, "hold");
  const started = yield* start(run, deployArgs, { FIXTURE_HOLD: hold });
  yield* fs.exists(`${hold}.waiting`).pipe(
    Effect.filterOrFail((waiting) => waiting),
    eventually({ within: "1 minute" }),
  );
  return { ...started, go: fs.writeFileString(`${hold}.go`, "") };
});

/** Runs SQL as the guest's root, past the state store. */
const query = (sql: string) =>
  Effect.gen(function* () {
    const { guest } = yield* fixture;
    return yield* Dev.inGuest(guest, `psql -d ${State.database} -v ON_ERROR_STOP=1 -tA`, sql);
  });

/** The resources the database has of a stack, in order. */
const recorded = (stack: string) =>
  query(`select fqn from alchemy_resource_state where stack = '${stack}' order by fqn`).pipe(
    Effect.map((rows) => Arr.filter(Str.split(Str.trim(rows), "\n"), Str.isNonEmpty)),
  );

test(
  "it listens on its socket alone, for the guest's root alone, and deploying it again changes nothing",
  Effect.gen(function* () {
    const { guest, stack } = yield* fixture;
    const listening = yield* Dev.inGuest(guest, "netstat -ltnp | grep postgres || true");
    expect(listening).toBe("");
    const nobody = yield* Dev.execInGuest(
      guest,
      `su -s /bin/sh nobody -c 'psql -d ${State.database} -U root -tAc "select 1"' 2>&1`,
    );
    expect(nobody.exitCode).not.toBe(0);
    expect(nobody.stdout).toContain("Peer authentication failed");
    const pid = Dev.inGuest(guest, "head -n 1 /var/lib/postgresql/18/data/postmaster.pid");
    const before = yield* pid;
    yield* stack.deploy(component(guest));
    const after = yield* pid;
    expect(after).toBe(before);
  }),
  { timeout: 120_000 },
);

test(
  "a deploy and its redeploy: the second plan is empty",
  Effect.gen(function* () {
    const run = yield* makeRun("redeploy");
    const first = yield* deploy(run, { FIXTURE_NOTES: "a,b" });
    expect(outcome(first)).toBe("succeeded");
    const names = yield* recorded(run.stack);
    expect(names).toEqual(["a", "b"]);
    const second = yield* deploy(run, { FIXTURE_NOTES: "a,b" });
    expect(outcome(second)).toBe("succeeded");
    expect(second.output).toContain("Plan: no changes");
  }).pipe(Effect.scoped),
  { timeout: 60_000 },
);

test(
  "the nightly check of a stack passes when nothing would change, and else fails and changes nothing",
  Effect.gen(function* () {
    const run = yield* makeRun("check");
    const check = (notes: string) =>
      alchemy(run, [...checkArgs, entrypoint, "--stage", STAGE], { FIXTURE_NOTES: notes });
    const deployed = yield* deploy(run, { FIXTURE_NOTES: "a,b" });
    expect(outcome(deployed)).toBe("succeeded");
    const same = yield* check("a,b");
    expect(outcome(same)).toBe("succeeded");
    const different = yield* check("a,c");
    expect(Number(different.exitCode)).toBe(1);
    expect(different.output).toContain("Plan: 1 to create, 1 to delete");
    const names = yield* recorded(run.stack);
    expect(names).toEqual(["a", "b"]);
  }).pipe(Effect.scoped),
  { timeout: 60_000 },
);

test(
  "two deploys of a stage at once: the second fails on the lock and writes nothing; a killed one leaves no lock",
  Effect.gen(function* () {
    const run = yield* makeRun("concurrent");
    const first = yield* held(run);
    const second = yield* deploy(run, { FIXTURE_NOTES: "b" });
    expect(second.exitCode).not.toBe(0);
    expect(second.output).toContain("another deploy holds the Postgres state lock");
    // No finalizer runs: the server ends the lock with the connection.
    yield* first.handle.kill({ killSignal: "SIGKILL" });
    const next = yield* deploy(run);
    expect(outcome(next)).toBe("succeeded");
    const names = yield* recorded(run.stack);
    expect(names).toEqual(["a"]);
  }).pipe(Effect.scoped),
  { timeout: 60_000 },
);

test(
  "a deploy that loses the database midway fails, and the next one finishes it",
  Effect.gen(function* () {
    const { guest } = yield* fixture;
    const run = yield* makeRun("lost");
    const first = yield* held(run);
    yield* Dev.inGuest(guest, "rc-service postgresql restart");
    yield* first.go;
    const failed = yield* Fiber.join(first.fiber);
    expect(failed.exitCode).not.toBe(0);
    const next = yield* deploy(run);
    expect(outcome(next)).toBe("succeeded");
    const after = yield* plan(run);
    expect(after.output).toContain("Plan: no changes");
  }).pipe(Effect.scoped),
  { timeout: 90_000 },
);

test(
  "a secret in state is never in the database in plaintext, and comes back from its dump",
  Effect.gen(function* () {
    const { guest, passphrase } = yield* fixture;
    const run = yield* makeRun("sealed");
    const secret = `canary-${SecureRandom.uuidV4Unsafe()}`;
    const notes = { FIXTURE_NOTES: "a,b", FIXTURE_SECRET: secret };
    const deployed = yield* deploy(run, notes);
    expect(outcome(deployed)).toBe("succeeded");
    const text = yield* Dev.inGuest(guest, `pg_dump ${State.database}`);
    expect(text).toContain(run.stack);
    for (const plain of [secret, Buffer.from(secret).toString("base64"), passphrase]) {
      expect(Str.includes(plain)(text)).toBe(false);
    }
    const wrong = yield* plan(run, { ...notes, ALCHEMY_STATE_PASSPHRASE: "not-it" });
    expect(wrong.exitCode).not.toBe(0);
    expect(wrong.output).toContain("wrong passphrase");

    // The database is lost, and put back as docs/decisions.md says.
    yield* Dev.inGuest(
      guest,
      `set -e
DUMP=$(mktemp -d)
${State.dump}
psql -d ${State.database} -qc 'delete from alchemy_resource_state; delete from alchemy_stack_output'
pg_restore --clean --if-exists --exit-on-error -d ${State.database} "$DUMP/${State.database}.pgdump"
rm -r "$DUMP"`,
    );
    const restored = yield* plan(run, notes);
    expect(restored.output).toContain("Plan: no changes");
  }).pipe(Effect.scoped),
  { timeout: 60_000 },
);

test(
  "a stage kept in local state moves to the database, over what that had of it",
  Effect.gen(function* () {
    const { url, passphrase } = yield* fixture;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const run = yield* makeRun("moved");
    const before = yield* deploy(run, { FIXTURE_NOTES: "old" });
    expect(outcome(before)).toBe("succeeded");
    // Without the database's address, as the bootstrap run deploys before there is one.
    const { STATE_DATABASE_URL: _, ...env } = run.env;
    const notes = { FIXTURE_NOTES: "a,b", FIXTURE_SECRET: `canary-${SecureRandom.uuidV4Unsafe()}` };
    const local = yield* deploy({ ...run, env }, notes);
    expect(outcome(local)).toBe("succeeded");
    const dotAlchemy = path.join(run.directory, ".alchemy");
    const record = yield* fs.readFileString(
      path.join(dotAlchemy, "state", run.stack, STAGE, "a.json"),
    );
    expect(record).toStartWith("alchemy:sealed:1:passphrase:");

    const moved = yield* State.moveFromLocal({
      dotAlchemy,
      url,
      passphrase: Redacted.make(passphrase),
      stage: STAGE,
    });
    expect(moved).toEqual([run.stack]);
    const names = yield* recorded(run.stack);
    expect(names).toEqual(["a", "b"]);
    const after = yield* plan(run, notes);
    expect(after.output).toContain("Plan: no changes");
    const again = yield* State.moveFromLocal({
      dotAlchemy,
      url,
      passphrase: Redacted.make(passphrase),
      stage: STAGE,
    });
    expect(again).toEqual([]);
  }).pipe(Effect.scoped),
  { timeout: 60_000 },
);
