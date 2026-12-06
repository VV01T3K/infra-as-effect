// The bucket store against a local S3-compatible server, driven through the alchemy CLI as a deploy runs it: each
// command is its own process, in a directory of its own (its `.alchemy`), on a stack of its own in one bucket.
import { expect } from "bun:test";
import * as Test from "@alchemy.run/test/Bun";
import * as S3 from "@distilled.cloud/s3";
import { UnknownAwsError } from "@distilled.cloud/s3/Errors";
import { plainCodec } from "alchemy/State/StateEncryption";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import { MOVED_TOKEN } from "../../../src/lib/State/index.ts";
import * as S3Server from "./S3Server.ts";

// No stack of the harness's own: the server lives in its shared scope, which it closes after the last test.
const { test, beforeAll } = Test.make({ providers: Layer.empty });

const STAGE = "test";
const entrypoint = `${import.meta.dir}/fixtures/stack.ts`;
const cli = `${import.meta.dir}/../../../node_modules/alchemy/bin/cli.js`;
const fixture = beforeAll(
  Effect.all({ server: S3Server.make, passphrase: S3Server.randomId }, { concurrency: 1 }).pipe(
    Effect.map(({ server, passphrase }) => ({ ...server, passphrase: `passphrase-${passphrase}` })),
  ),
  { timeout: 120_000 },
);

/** One test's stack, and the directory its commands run in. */
interface Run {
  readonly stack: string;
  readonly directory: string;
  readonly env: Record<string, string>;
}

const makeRun = Effect.fnUntraced(function* (name: string) {
  const server = yield* fixture;
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "iae-state-test-" });
  const id = yield* S3Server.randomId;
  const stack = `iae-state-${id}-${name}`;
  return {
    stack,
    directory,
    env: {
      STATE_STORE: "bucket",
      STATE_BUCKET_ENDPOINT: server.endpoint,
      STATE_BUCKET_NAME: server.bucket,
      STATE_BUCKET_ACCESS_KEY_ID: server.accessKeyId,
      STATE_BUCKET_SECRET_ACCESS_KEY: server.secretAccessKey,
      STATE_BUCKET_REGION: "auto",
      ALCHEMY_STATE_PASSPHRASE: server.passphrase,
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

const deploy = (run: Run, env: Record<string, string> = {}) =>
  alchemy(run, ["deploy", entrypoint, "--stage", STAGE, "--yes"], env);

const plan = (run: Run, env: Record<string, string> = {}) =>
  alchemy(run, ["plan", entrypoint, "--stage", STAGE], env);

const migrate = (run: Run, args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
  alchemy(run, ["state", "migrate", "--config", entrypoint, "--stack", run.stack, ...args], env);

/** The command's result, as the expectation shows it: a failure shows the output. */
const outcome = (result: { readonly exitCode: number; readonly output: string }) =>
  result.exitCode === 0 ? "succeeded" : result.output;

const heldMessage = (run: Run) => `another deploy holds the S3 state lock '${run.stack}/${STAGE}'`;

/** Every key in the bucket under `prefix`, sorted, read past the state store. */
const bucketKeys = (prefix: string) =>
  Effect.gen(function* () {
    const server = yield* fixture;
    const keys = yield* S3.listObjectsV2.pages({ Bucket: server.bucket, Prefix: prefix }).pipe(
      Stream.flatMap((page) => Stream.fromIterable(page.Contents ?? [])),
      Stream.map((object) => object.Key ?? ""),
      Stream.runCollect,
      Effect.provideContext(server.context),
    );
    return Arr.sort(keys, Str.Order);
  });

/** An object's text, read past the state store. */
const objectText = (key: string) =>
  Effect.gen(function* () {
    const server = yield* fixture;
    const object = yield* S3.getObject({ Bucket: server.bucket, Key: key }).pipe(
      Effect.provideContext(server.context),
    );
    return object.Body === undefined
      ? ""
      : yield* object.Body.pipe(Stream.decodeText, Stream.mkString);
  });

const stageKeys = (run: Run, files: ReadonlyArray<string>) =>
  Arr.sort(
    Arr.map(files, (file) => `${run.stack}/${STAGE}/${file}`),
    Str.Order,
  );

const Lease = Schema.fromJsonString(
  Schema.Struct({ token: Schema.String, expiresAt: Schema.Finite }),
);

const readLease = (run: Run) =>
  objectText(`${run.stack}/${STAGE}/__lease__.json`).pipe(
    Effect.flatMap(Schema.decodeEffect(Lease)),
  );

/** Replaces the stage's lease object, past the state store. */
const writeLease = (run: Run, lease: typeof Lease.Type) =>
  Effect.gen(function* () {
    const server = yield* fixture;
    const body = yield* Schema.encodeEffect(Lease)(lease);
    yield* S3.putObject({
      Bucket: server.bucket,
      Key: `${run.stack}/${STAGE}/__lease__.json`,
      Body: body,
    }).pipe(Effect.provideContext(server.context));
  });

/** Waits for `file` to exist. */
const waitFor = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.exists(file).pipe(
      Effect.repeat({
        until: (exists) => exists,
        schedule: Schedule.spaced("100 millis").pipe(Schedule.upTo({ duration: "60 seconds" })),
      }),
    );
    const exists = yield* fs.exists(file);
    expect(exists).toBe(true);
  });

test(
  "the S3 server takes conditional writes, as the lease needs",
  Effect.gen(function* () {
    const server = yield* fixture;
    const id = yield* S3Server.randomId;
    const object = { Bucket: server.bucket, Key: `probe-${id}` };
    yield* Effect.gen(function* () {
      const created = yield* S3.putObject({ ...object, Body: "1", IfNoneMatch: "*" });
      // If-None-Match: * on an object that exists.
      const recreated = yield* Effect.flip(
        S3.putObject({ ...object, Body: "2", IfNoneMatch: "*" }),
      );
      expect(recreated).toBeInstanceOf(S3.PreconditionFailed);
      // If-Match at another version.
      const stale = yield* Effect.flip(S3.putObject({ ...object, Body: "3", IfMatch: '"0"' }));
      expect(stale).toBeInstanceOf(S3.PreconditionFailed);
      const updated = yield* S3.putObject({ ...object, Body: "4", IfMatch: created.ETag ?? "" });
      expect(updated.ETag).not.toBe(created.ETag);
      // A delete at another version leaves the object.
      const staleDelete = yield* Effect.flip(
        S3.deleteObject({ ...object, IfMatch: created.ETag ?? "" }),
      );
      expect(staleDelete instanceof UnknownAwsError && staleDelete.status).toBe(412);
      const kept = yield* S3.getObject(object);
      expect(kept.ETag).toBe(updated.ETag);
      yield* S3.deleteObject({ ...object, IfMatch: updated.ETag ?? "" });
      const gone = yield* Effect.flip(S3.getObject(object));
      expect(gone).toBeInstanceOf(S3.NoSuchKey);
    }).pipe(Effect.provideContext(server.context));
  }),
  { timeout: 60_000 },
);

test(
  "a deploy and its redeploy: the second plan is empty",
  Effect.gen(function* () {
    const run = yield* makeRun("redeploy");
    const first = yield* deploy(run, { FIXTURE_NOTES: "a,b" });
    expect(outcome(first)).toBe("succeeded");
    // The records and output, and no lease once the deploy ends.
    const keys = yield* bucketKeys(`${run.stack}/`);
    expect(keys).toEqual(stageKeys(run, ["__stack_output__.json", "a.json", "b.json"]));

    const second = yield* deploy(run, { FIXTURE_NOTES: "a,b" });
    expect(outcome(second)).toBe("succeeded");
    expect(second.output).toContain("Plan: no changes");
    const third = yield* plan(run, { FIXTURE_NOTES: "a,b" });
    expect(outcome(third)).toBe("succeeded");
    expect(third.output).toContain("Plan: no changes");
  }).pipe(Effect.scoped),
  { timeout: 60_000 },
);

test(
  "two deploys of a stage at once: the second fails on the lease and writes nothing",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const run = yield* makeRun("concurrent");
    const hold = path.join(run.directory, "hold");
    const first = yield* start(run, ["deploy", entrypoint, "--stage", STAGE, "--yes"], {
      FIXTURE_NOTES: "a",
      FIXTURE_HOLD: hold,
    });
    yield* waitFor(`${hold}.waiting`);

    const second = yield* deploy(run, { FIXTURE_NOTES: "b" });
    expect(second.exitCode).not.toBe(0);
    expect(second.output).toContain(heldMessage(run));

    yield* fs.writeFileString(`${hold}.go`, "");
    const finished = yield* Fiber.join(first.fiber);
    expect(outcome(finished)).toBe("succeeded");
    // Only the first deploy's note.
    const keys = yield* bucketKeys(`${run.stack}/`);
    expect(keys).toEqual(stageKeys(run, ["__stack_output__.json", "a.json"]));
    const after = yield* plan(run, { FIXTURE_NOTES: "a" });
    expect(after.output).toContain("Plan: no changes");
  }).pipe(Effect.scoped),
  { timeout: 60_000 },
);

test(
  "a killed deploy's lease expires, and the next deploy takes it",
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const run = yield* makeRun("killed");
    const hold = path.join(run.directory, "hold");
    const killed = yield* start(run, ["deploy", entrypoint, "--stage", STAGE, "--yes"], {
      FIXTURE_HOLD: hold,
    });
    yield* waitFor(`${hold}.waiting`);
    // No finalizer runs: the lease stays.
    yield* killed.handle.kill({ killSignal: "SIGKILL" });
    const lease = yield* readLease(run);

    const early = yield* deploy(run);
    expect(early.exitCode).not.toBe(0);
    expect(early.output).toContain(heldMessage(run));

    // A lease that is not renewed ends within a minute (Alchemy's fixed lease time). The test does not wait that
    // minute out: it moves the killed deploy's lease past its end, as the clock would, token and all.
    const now = yield* Clock.currentTimeMillis;
    expect(lease.expiresAt).toBeGreaterThan(now);
    expect(lease.expiresAt).toBeLessThanOrEqual(now + 60_000);
    yield* writeLease(run, { ...lease, expiresAt: now - 1000 });
    const next = yield* deploy(run);
    expect(outcome(next)).toBe("succeeded");
    const keys = yield* bucketKeys(`${run.stack}/`);
    expect(keys).toEqual(stageKeys(run, ["__stack_output__.json", "a.json"]));
  }).pipe(Effect.scoped),
  { timeout: 60_000 },
);

test(
  "a secret in state never reaches the bucket in plaintext, and opens only with the passphrase",
  Effect.gen(function* () {
    const { passphrase } = yield* fixture;
    const run = yield* makeRun("leak");
    const ids = yield* Effect.all([S3Server.randomId, S3Server.randomId], { concurrency: 1 });
    const secret = `canary-${Arr.join(ids, "")}`;
    const deployed = yield* deploy(run, { FIXTURE_NOTES: "a,b", FIXTURE_SECRET: secret });
    expect(outcome(deployed)).toBe("succeeded");

    // Every object in the bucket, every test's included.
    const keys = yield* bucketKeys("");
    expect(keys).toContain(`${run.stack}/${STAGE}/a.json`);
    const texts = yield* Effect.forEach(keys, objectText, { concurrency: 4 });
    const encoded = Buffer.from(secret).toString("base64");
    const leaks = Arr.filter(
      texts,
      (text) =>
        Str.includes(secret)(text) || Str.includes(encoded)(text) || Str.includes(passphrase)(text),
    );
    expect(leaks).toEqual([]);
    const record = yield* objectText(`${run.stack}/${STAGE}/a.json`);
    expect(record).toStartWith("alchemy:sealed:1:passphrase:");

    // Without the passphrase: a store with another, and one with no encryption at all.
    const wrong = yield* plan(run, { FIXTURE_NOTES: "a,b", ALCHEMY_STATE_PASSPHRASE: "not-it" });
    expect(wrong.exitCode).not.toBe(0);
    expect(wrong.output).toContain(
      `Could not open the encrypted secrets of '${run.stack}/${STAGE}': wrong passphrase`,
    );
    const plain = yield* Effect.flip(
      plainCodec.decode<object>({ stack: run.stack, stage: STAGE }, record, "a.json"),
    );
    expect(plain.message).toContain("its secrets are encrypted with 'passphrase'");
    const right = yield* plan(run, { FIXTURE_NOTES: "a,b", FIXTURE_SECRET: secret });
    expect(right.output).toContain("Plan: no changes");
  }).pipe(Effect.scoped),
  { timeout: 60_000 },
);

test(
  "state migrate moves a stage to local state and back: the break-glass path",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const run = yield* makeRun("migrate");
    const id = yield* S3Server.randomId;
    const secret = `canary-${id}`;
    const notes = { FIXTURE_NOTES: "a,b", FIXTURE_SECRET: secret };
    const deployed = yield* deploy(run, notes);
    expect(outcome(deployed)).toBe("succeeded");

    // To local state; the bucket keeps the stage, locked.
    const rolledBack = yield* migrate(run, ["--rollback"]);
    expect(outcome(rolledBack)).toBe("succeeded");
    expect(rolledBack.output).toContain(`${run.stack}/${STAGE}: rolled-back (2 records)`);
    const localStage = path.join(run.directory, ".alchemy", "state", run.stack, STAGE);
    const localRecord = yield* fs.readFileString(path.join(localStage, "a.json"));
    expect(localRecord).toStartWith("alchemy:sealed:1:passphrase:");
    expect(localRecord).not.toContain(secret);
    const lock = yield* readLease(run);
    expect(lock.token).toBe(MOVED_TOKEN);
    const fromBucket = yield* deploy(run, notes);
    expect(fromBucket.exitCode).not.toBe(0);
    expect(fromBucket.output).toContain(heldMessage(run));

    // Deploys from local state while the bucket is out.
    const local = { ...notes, STATE_STORE: "local" };
    const localPlan = yield* plan(run, local);
    expect(localPlan.output).toContain("Plan: no changes");
    const changed = yield* deploy(run, { ...local, FIXTURE_NOTES: "a,b,c" });
    expect(outcome(changed)).toBe("succeeded");

    // Back to the bucket: only a named stage moves.
    const unnamed = yield* migrate(run, []);
    expect(unnamed.exitCode).not.toBe(0);
    expect(unnamed.output).toContain("Name the stage to move from local state into the bucket");
    const migrated = yield* migrate(run, ["--stage", STAGE]);
    expect(outcome(migrated)).toBe("succeeded");
    expect(migrated.output).toContain(`${run.stack}/${STAGE}: migrated (3 records)`);
    const localLeft = yield* fs.exists(localStage);
    expect(localLeft).toBe(false);
    const keys = yield* bucketKeys(`${run.stack}/`);
    expect(keys).toEqual(stageKeys(run, ["__stack_output__.json", "a.json", "b.json", "c.json"]));
    const after = yield* plan(run, { ...notes, FIXTURE_NOTES: "a,b,c" });
    expect(after.output).toContain("Plan: no changes");
  }).pipe(Effect.scoped),
  { timeout: 90_000 },
);

/** Sets the stage's migration lock at `phase`, as a run that stopped there leaves it. */
const setLock = (run: Run, phase: string) =>
  Effect.gen(function* () {
    const server = yield* fixture;
    const lease = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
      token: MOVED_TOKEN,
      expiresAt: Number.MAX_SAFE_INTEGER,
      phase,
    });
    yield* S3.putObject({
      Bucket: server.bucket,
      Key: `${run.stack}/${STAGE}/__lease__.json`,
      Body: lease,
    }).pipe(Effect.provideContext(server.context));
  });

test(
  "a migration that stopped part way is finished by the next run, and no record is lost",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const run = yield* makeRun("interrupted");
    const localStage = path.join(run.directory, ".alchemy", "state", run.stack, STAGE);
    const deployed = yield* deploy(run, { FIXTURE_NOTES: "a,b" });
    expect(outcome(deployed)).toBe("succeeded");

    // A rollback that stopped after the first record: local state has a part.
    const rolledBack = yield* migrate(run, ["--rollback"]);
    expect(outcome(rolledBack)).toBe("succeeded");
    yield* setLock(run, "to-local");
    yield* fs.remove(path.join(localStage, "b.json"));
    const early = yield* migrate(run, ["--stage", STAGE]);
    expect(early.output).toContain("a rollback of it did not finish");
    const again = yield* migrate(run, ["--rollback"]);
    expect(again.output).toContain(`${run.stack}/${STAGE}: rolled-back (2 records)`);
    const restored = yield* fs.readDirectory(localStage);
    expect(Arr.sort(restored, Str.Order)).toEqual(["__stack_output__.json", "a.json", "b.json"]);

    // A move back that stopped while removing the local copy: the bucket has all three, local state one.
    const local = { FIXTURE_NOTES: "a,b,c", STATE_STORE: "local" };
    const changed = yield* deploy(run, local);
    expect(outcome(changed)).toBe("succeeded");
    const kept = yield* fs.readFileString(path.join(localStage, "c.json"));
    const migrated = yield* migrate(run, ["--stage", STAGE]);
    expect(outcome(migrated)).toBe("succeeded");
    yield* setLock(run, "to-bucket");
    yield* fs.makeDirectory(localStage, { recursive: true });
    yield* fs.writeFileString(path.join(localStage, "c.json"), kept);
    const finished = yield* migrate(run, ["--stage", STAGE]);
    expect(outcome(finished)).toBe("succeeded");
    const localLeft = yield* fs.exists(localStage);
    expect(localLeft).toBe(false);
    const keys = yield* bucketKeys(`${run.stack}/`);
    expect(keys).toEqual(stageKeys(run, ["__stack_output__.json", "a.json", "b.json", "c.json"]));
    const after = yield* plan(run, { FIXTURE_NOTES: "a,b,c" });
    expect(after.output).toContain("Plan: no changes");
  }).pipe(Effect.scoped),
  { timeout: 90_000 },
);
