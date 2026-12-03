// `alchemy state migrate` for the bucket store: the break-glass path for an outage of the bucket. `--rollback` moves
// stages from the bucket to local state and locks them in the bucket; without it, stages move from local state back
// into the bucket, which unlocks them.
//
// The lock is the stage's lease object with a token that never expires (`MOVED_TOKEN`): every deploy from the bucket
// fails on it as on another deploy's lease. It is taken only where no deploy holds the lease, with the same conditional
// writes a deploy uses, and it records which copy is whole (`Phase`), so a run that stops anywhere is finished by the
// next. One migration at a time: two runs of one stage at once are not guarded against.
import { decodeFqn, encodeFqn } from "alchemy/FQN";
import type { BucketObjects } from "alchemy/State/BucketState";
import {
  type PersistedState,
  type StateMigration,
  type StateMigrationRequest,
  type StateService,
  StateStoreError,
} from "alchemy/State/State";
import { encodeState } from "alchemy/State/StateEncoding";
import type { StateCodec } from "alchemy/State/StateEncryption";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

const LEASE_FILE = "__lease__.json";
const OUTPUT_FILE = "__stack_output__.json";

/** The lease token of a stage moved to local state. */
export const MOVED_TOKEN = "moved:local-state";

export interface Stores {
  /** The bucket's objects, as the bucket store writes them. */
  readonly objects: BucketObjects;
  /** The bucket store's codec: how its records are sealed. */
  readonly codec: StateCodec;
  /** The bucket store's key prefix. */
  readonly prefix: string;
  /** The break-glass local store. */
  readonly local: StateService;
}

interface Stage {
  readonly stack: string;
  readonly stage: string;
}

/** A stage's records by FQN, and its output. */
interface Contents {
  readonly records: ReadonlyMap<string, PersistedState>;
  readonly output: unknown;
}

const isEmpty = (contents: Contents) =>
  contents.records.size === 0 && contents.output === undefined;

const failure = (message: string) => new StateStoreError({ message });

const Json = Schema.fromJsonString(Schema.Unknown);

/** The contents as stored, secrets in the clear, records in FQN order: equal text is equal state. */
const canonical = (contents: Contents) =>
  Schema.encodeEffect(Json)({
    records: Arr.map(
      Arr.sort(
        [...contents.records.entries()],
        Order.mapInput(Str.Order, ([fqn]: readonly [string, PersistedState]) => fqn),
      ),
      ([fqn, value]) => [fqn, encodeState(value)],
    ),
    output: encodeState(contents.output),
  }).pipe(Effect.mapError((cause) => failure(`state that is not JSON: ${cause.message}`)));

const same = (a: Contents, b: Contents) =>
  Effect.all([canonical(a), canonical(b)], { concurrency: 1 }).pipe(
    Effect.map(([left, right]) => left === right),
  );

/**
 * Where a locked stage is whole:
 * - `to-local`: in the bucket; a rollback is copying it to local state.
 * - `local`: in local state, which deploys may since have changed.
 * - `to-bucket`: in the bucket, copied from local state; the local copy is being removed.
 */
const Phase = Schema.Literals(["to-local", "local", "to-bucket"]);
type Phase = typeof Phase.Type;

/** A lease as Alchemy's bucket store writes it, and the phase this migration adds to its lock. */
const Lease = Schema.fromJsonString(
  Schema.Struct({
    token: Schema.String,
    expiresAt: Schema.Finite,
    phase: Schema.optional(Phase),
  }),
);

/** Unreadable is expired, as Alchemy's store reads it. */
const parseLease = (text: string) =>
  Option.getOrElse(Schema.decodeOption(Lease)(text), (): typeof Lease.Type => ({
    token: "",
    expiresAt: 0,
  }));

const lockRecord = (phase: Phase) =>
  Schema.encodeEffect(Lease)({
    token: MOVED_TOKEN,
    expiresAt: Number.MAX_SAFE_INTEGER,
    phase,
  }).pipe(Effect.mapError((cause) => failure(cause.message)));

const blocked = (s: Stage, reason: string): StateMigration => ({ ...s, status: "blocked", reason });

/** A stage's failure is its own result; the other stages still move. */
const settle = (s: Stage) => (self: Effect.Effect<StateMigration, StateStoreError>) =>
  self.pipe(
    Effect.catchTag("StateStoreError", (error) =>
      Effect.succeed<StateMigration>({ ...s, status: "failed", reason: error.message }),
    ),
  );

/** Every stage a store lists. */
const stagesOf = (
  listStacks: Effect.Effect<ReadonlyArray<string>, StateStoreError>,
  listStages: (stack: string) => Effect.Effect<ReadonlyArray<string>, StateStoreError>,
) =>
  listStacks.pipe(
    Effect.flatMap((stacks) =>
      Effect.forEach(
        stacks,
        (stack) =>
          listStages(stack).pipe(Effect.map(Arr.map((stage): Stage => ({ stack, stage })))),
        { concurrency: 1 },
      ),
    ),
    Effect.map(Arr.flatten),
  );

/** `StateService.migrate` of the bucket store in `stores`. */
export const makeMigrate = (stores: Stores) => {
  const { objects, codec, local } = stores;
  // As the bucket store forms keys.
  const prefix = stores.prefix === "" ? "" : `${Str.replace(/\/+$/, "")(stores.prefix)}/`;
  const stagePrefix = ({ stack, stage }: Stage) => `${prefix}${stack}/${stage}/`;
  const leaseKey = (s: Stage) => `${stagePrefix(s)}${LEASE_FILE}`;
  const outputKey = (s: Stage) => `${stagePrefix(s)}${OUTPUT_FILE}`;
  const resourceKey = (s: Stage, fqn: string) => `${stagePrefix(s)}${encodeFqn(fqn)}.json`;

  const readBucketStage = Effect.fn(function* (s: Stage) {
    const records = new Map<string, PersistedState>();
    let output: unknown;
    const keys = yield* objects.listKeys(stagePrefix(s));
    for (const key of keys) {
      const file = Str.slice(stagePrefix(s).length)(key);
      if (file === LEASE_FILE || !Str.endsWith(".json")(file)) continue;
      const object = yield* objects.read(key);
      if (object === undefined) continue;
      const value = yield* codec.decode<PersistedState>(s, object.text, `state object '${key}'`);
      if (file === OUTPUT_FILE) output = value;
      else records.set(decodeFqn(Str.slice(0, -".json".length)(file)), value);
    }
    return { records, output } satisfies Contents;
  });

  const writeBucketStage = Effect.fn(function* (s: Stage, contents: Contents) {
    const wanted = new Set(Arr.map([...contents.records.keys()], (fqn) => resourceKey(s, fqn)));
    if (contents.output !== undefined) wanted.add(outputKey(s));
    const keys = yield* objects.listKeys(stagePrefix(s));
    const stale = Arr.filter(keys, (key) => key !== leaseKey(s) && !wanted.has(key));
    if (stale.length > 0) yield* objects.deleteMany(stale);
    for (const [fqn, value] of contents.records) {
      const text = yield* codec.encode(s, value, 2);
      yield* objects.write(resourceKey(s, fqn), text);
    }
    if (contents.output !== undefined) {
      const text = yield* codec.encode(s, contents.output, 2);
      yield* objects.write(outputKey(s), text);
    }
  });

  const readLocalStage = Effect.fn(function* (s: Stage) {
    const records = new Map<string, PersistedState>();
    const fqns = yield* local.list(s);
    for (const fqn of fqns) {
      const value = yield* local.get({ ...s, fqn });
      if (value !== undefined) records.set(fqn, value);
    }
    const output = yield* local.getOutput(s);
    return { records, output } satisfies Contents;
  });

  const writeLocalStage = Effect.fn(function* (s: Stage, contents: Contents) {
    for (const [fqn, value] of contents.records) yield* local.set({ ...s, fqn, value });
    if (contents.output !== undefined) yield* local.setOutput({ ...s, value: contents.output });
  });

  const readLease = (s: Stage) =>
    objects
      .read(leaseKey(s))
      .pipe(
        Effect.map((object) =>
          object === undefined
            ? undefined
            : { version: object.version, ...parseLease(object.text) },
        ),
      );

  /** Lock the stage in the bucket at `phase`, unless a deploy or a migration holds it: the lock's version, or why not. */
  const lock = Effect.fn(function* (s: Stage, phase: Phase) {
    const record = yield* lockRecord(phase);
    const created = yield* objects.write(leaseKey(s), record, { ifAbsent: true });
    if (created !== undefined) return { version: created };
    const lease = yield* readLease(s);
    if (lease === undefined) return { held: "its lease changed while the lock was taken" };
    if (lease.token === MOVED_TOKEN) return { held: "another migration locked it" };
    const now = yield* Clock.currentTimeMillis;
    if (lease.expiresAt > now) {
      const until = DateTime.formatIso(DateTime.makeUnsafe(lease.expiresAt));
      return { held: `a deploy holds its lease until ${until}` };
    }
    const replaced = yield* objects.write(leaseKey(s), record, { ifVersion: lease.version });
    return replaced === undefined ? { held: "a deploy took its lease" } : { version: replaced };
  });

  /** Moves the lock at `version` on to `phase`: its new version. */
  const advance = Effect.fn(function* (s: Stage, version: string, phase: Phase) {
    const record = yield* lockRecord(phase);
    const advanced = yield* objects.write(leaseKey(s), record, { ifVersion: version });
    if (advanced === undefined) {
      return yield* failure(`the lock of '${s.stack}/${s.stage}' changed during the migration`);
    }
    return advanced;
  });

  /** Bucket to local state; the stage stays locked in the bucket. */
  const rollback = Effect.fn(function* (s: Stage) {
    const lease = yield* readLease(s);
    let version: string;
    if (lease?.token === MOVED_TOKEN && lease.phase !== "local") {
      // The bucket's copy is whole, and whatever local state has of it is a part.
      version = lease.version;
      yield* local.deleteStack(s);
    } else {
      const existing = yield* readLocalStage(s);
      if (lease?.token === MOVED_TOKEN) {
        const inBucket = yield* readBucketStage(s);
        const unchanged = yield* same(existing, inBucket);
        if (unchanged) return { ...s, status: "already-rolled-back" } satisfies StateMigration;
        return blocked(
          s,
          "it was rolled back, and local state has changed it since: move it to the bucket first (alchemy state migrate --stage)",
        );
      }
      if (!isEmpty(existing)) {
        return blocked(s, "local state already holds this stage: remove it to roll back");
      }
      const locked = yield* lock(s, "to-local");
      if ("held" in locked) return blocked(s, locked.held);
      version = locked.version;
    }
    const contents = yield* readBucketStage(s);
    yield* writeLocalStage(s, contents);
    const copy = yield* readLocalStage(s);
    const copied = yield* same(copy, contents);
    if (!copied) {
      return yield* failure(
        `the local copy of '${s.stack}/${s.stage}' differs from the bucket's; the stage stays locked in the bucket`,
      );
    }
    yield* advance(s, version, "local");
    return { ...s, status: "rolled-back", records: contents.records.size } satisfies StateMigration;
  });

  /**
   * Local state to the bucket: copy, mark the lock `to-bucket`, remove the local copy, unlock. A run that stops after
   * the mark is finished by the next one without copying again.
   */
  const forward = Effect.fn(function* (s: Stage) {
    const lease = yield* readLease(s);
    const contents = yield* readLocalStage(s);
    let version: string;
    if (lease?.token === MOVED_TOKEN) {
      if (lease.phase === "to-local") {
        return blocked(
          s,
          "a rollback of it did not finish, so local state may hold only part of it: run alchemy state migrate --rollback again",
        );
      }
      version = lease.version;
    } else {
      if (isEmpty(contents)) return blocked(s, "local state has none of it");
      const locked = yield* lock(s, "local");
      if ("held" in locked) return blocked(s, locked.held);
      version = locked.version;
    }
    if (lease?.phase !== "to-bucket") {
      if (isEmpty(contents)) {
        return blocked(
          s,
          `the bucket holds it locked, and local state has none of it. Restore the local copy and run this again, or, if it was destroyed from local state, delete ${leaseKey(s)} in the bucket and destroy it from there`,
        );
      }
      yield* writeBucketStage(s, contents);
      const copy = yield* readBucketStage(s);
      const copied = yield* same(copy, contents);
      if (!copied) {
        return yield* failure(
          `the bucket's copy of '${s.stack}/${s.stage}' differs from local state; the stage stays locked in the bucket, and local state keeps it`,
        );
      }
      version = yield* advance(s, version, "to-bucket");
    }
    yield* local.deleteStack(s);
    yield* objects.delete(leaseKey(s), version);
    return { ...s, status: "migrated", records: contents.records.size } satisfies StateMigration;
  });

  const bucketStages = stagesOf(objects.listChildren(prefix), (stack) =>
    objects.listChildren(`${prefix}${stack}/`),
  );

  return (
    request: StateMigrationRequest,
  ): Effect.Effect<ReadonlyArray<StateMigration>, StateStoreError> => {
    const selected = (s: Stage) =>
      (request.stack === undefined || s.stack === request.stack) &&
      (request.stage === undefined || s.stage === request.stage);
    return Effect.gen(function* () {
      if (request.rollback === true) {
        const inBucket = yield* bucketStages;
        const stages = Arr.filter(inBucket, selected);
        return yield* Effect.forEach(stages, (s) => rollback(s).pipe(settle(s)), {
          concurrency: 1,
        });
      }
      // Local state also holds the local stages' own state: only a named stage moves.
      if (request.stage === undefined) {
        return yield* failure(
          "Name the stage to move from local state into the bucket: alchemy state migrate --stage <stage>",
        );
      }
      const fromLocal = yield* stagesOf(local.listStacks(), (stack) => local.listStages(stack));
      const inBucket = yield* bucketStages;
      // And those an earlier run copied but left locked.
      const leftLocked = yield* Effect.filter(
        Arr.filter(inBucket, selected),
        (s) => readLease(s).pipe(Effect.map((lease) => lease?.token === MOVED_TOKEN)),
        { concurrency: 1 },
      );
      const candidates: ReadonlyArray<Stage> = [...Arr.filter(fromLocal, selected), ...leftLocked];
      const stages = Arr.dedupeWith(
        candidates,
        (a, b) => a.stack === b.stack && a.stage === b.stage,
      );
      return yield* Effect.forEach(stages, (s) => forward(s).pipe(settle(s)), { concurrency: 1 });
    });
  };
};
