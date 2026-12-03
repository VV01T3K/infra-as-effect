// The live stage's state: Alchemy's bucket store over an S3-compatible bucket (Cloudflare R2 in the lab), every secret
// sealed with a passphrase. Where the bucket is and the keys to it come from config, so a test points it at a local
// container and the live stage at R2. Local stages keep `Alchemy.localState()`.
import * as S3 from "@distilled.cloud/s3";
import { Credentials } from "@distilled.cloud/s3/Credentials";
import { Endpoint } from "@distilled.cloud/s3/Endpoint";
import { UnknownAwsError } from "@distilled.cloud/s3/Errors";
import { type BucketObjects, makeBucketState } from "alchemy/State/BucketState";
import { localState, makeLocalState } from "alchemy/State/LocalState";
import { passphraseEncryption } from "alchemy/State/PassphraseEncryption";
import { State, StateStoreError } from "alchemy/State/State";
import { makeSealingCodec, StateEncryption } from "alchemy/State/StateEncryption";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as LogLevel from "effect/LogLevel";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as References from "effect/References";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import { makeMigrate } from "./Migrate.ts";

/** Where the state bucket is, and the keys to it. The passphrase is `ALCHEMY_STATE_PASSPHRASE`. */
export const BucketConfig = Config.all({
  /** The S3 API's base URL: `https://<account id>.r2.cloudflarestorage.com` for R2. */
  endpoint: Config.String("STATE_BUCKET_ENDPOINT"),
  bucket: Config.String("STATE_BUCKET_NAME"),
  accessKeyId: Config.Redacted("STATE_BUCKET_ACCESS_KEY_ID"),
  secretAccessKey: Config.Redacted("STATE_BUCKET_SECRET_ACCESS_KEY"),
  /** The region the keys sign for: `auto` for R2. */
  region: Config.String("STATE_BUCKET_REGION").pipe(Config.withDefault("auto")),
  /** Key prefix within the bucket. */
  prefix: Config.String("STATE_BUCKET_PREFIX").pipe(Config.withDefault("")),
});

/** Most keys S3 takes in one DeleteObjects call. */
const DELETE_BATCH_SIZE = 1000;

type S3Context = Credentials | Endpoint | HttpClient.HttpClient;

/**
 * Debug and Trace records off: the S3 client logs request and response bodies at Debug, and those are state records.
 * A stricter floor stays. Alchemy's own S3 store does the same.
 */
const withoutClientDebugLogs = Effect.updateService(References.MinimumLogLevel, (level) =>
  LogLevel.isLessThan(level, "Info") ? "Info" : level,
);

/** A failure of a conditional request that S3 has no error type for on that operation: DeleteObject's 412. */
const isPreconditionFailed = (error: unknown) =>
  error instanceof UnknownAwsError && error.status === 412;

/**
 * The objects of `bucket`, versioned by ETag, as Alchemy's bucket store uses them. The conditional writes the lease
 * needs are `If-None-Match: *` and `If-Match: <etag>`.
 */
const s3Objects = (
  bucket: string,
  run: <A, E>(effect: Effect.Effect<A, E, S3Context>) => Effect.Effect<A, StateStoreError>,
): BucketObjects => ({
  listKeys: (prefix) =>
    run(
      S3.listObjectsV2.pages({ Bucket: bucket, Prefix: prefix }).pipe(
        Stream.flatMap((page) => Stream.fromIterable(page.Contents ?? [])),
        Stream.map((object) => object.Key),
        Stream.filter((key): key is string => key !== undefined),
        Stream.runCollect,
      ),
    ),
  listChildren: (prefix) =>
    run(
      S3.listObjectsV2.pages({ Bucket: bucket, Prefix: prefix, Delimiter: "/" }).pipe(
        Stream.flatMap((page) => Stream.fromIterable(page.CommonPrefixes ?? [])),
        Stream.map((common) => common.Prefix),
        Stream.filter((child): child is string => child !== undefined),
        // `{prefix}{name}/` -> `{name}`
        Stream.map(Str.slice(prefix.length, -1)),
        Stream.runCollect,
      ),
    ),
  read: (key) =>
    run(
      S3.getObject({ Bucket: bucket, Key: key }).pipe(
        Effect.flatMap((result) =>
          result.Body === undefined
            ? Effect.undefined
            : result.Body.pipe(
                Stream.decodeText,
                Stream.mkString,
                Effect.map((text) => ({ text, version: result.ETag ?? "" })),
              ),
        ),
        Effect.catchTag("NoSuchKey", () => Effect.undefined),
      ),
    ),
  write: (key, body, condition) =>
    run(
      S3.putObject({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: "application/json",
        ...(condition === undefined
          ? {}
          : "ifAbsent" in condition
            ? { IfNoneMatch: "*" }
            : { IfMatch: condition.ifVersion }),
      }).pipe(
        Effect.flatMap((result) =>
          result.ETag === undefined
            ? Effect.fail(
                new StateStoreError({
                  message: `state object '${key}' was written without an ETag`,
                }),
              )
            : Effect.succeed<string | undefined>(result.ETag),
        ),
        // S3 answers 409 to a conditional write racing another on the same key; trying again settles it.
        Effect.retry({
          while: Predicate.isTagged("ConditionalRequestConflict"),
          schedule: Schedule.spaced("200 millis"),
          times: 4,
        }),
        // The condition did not hold.
        Effect.catchTag(
          ["PreconditionFailed", "ConditionalRequestConflict"],
          () => Effect.undefined,
        ),
      ),
    ),
  delete: (key, ifVersion) =>
    run(
      S3.deleteObject({
        Bucket: bucket,
        Key: key,
        ...(ifVersion === undefined ? {} : { IfMatch: ifVersion }),
      }).pipe(
        Effect.asVoid,
        // At another version: the contract is to leave it and succeed.
        Effect.catchIf(isPreconditionFailed, () => Effect.void),
      ),
    ),
  deleteMany: (keys) =>
    run(
      Effect.forEach(
        Array.from({ length: Math.ceil(keys.length / DELETE_BATCH_SIZE) }, (_, i) =>
          keys.slice(i * DELETE_BATCH_SIZE, (i + 1) * DELETE_BATCH_SIZE),
        ),
        (batch) =>
          S3.deleteObjects({
            Bucket: bucket,
            Delete: { Objects: Arr.map(batch, (Key) => ({ Key })), Quiet: true },
          }).pipe(
            // A key S3 could not delete is in the answer, not a failed request.
            Effect.flatMap(({ Errors: errors = [] }) =>
              errors.length === 0
                ? Effect.void
                : Effect.fail(
                    new StateStoreError({
                      message: `could not delete ${Arr.join(
                        Arr.map(errors, (error) => `'${error.Key}' (${error.Code})`),
                        ", ",
                      )}`,
                    }),
                  ),
            ),
          ),
        { discard: true, concurrency: 1 },
      ),
    ),
});

/** The bucket from config, the codec of the passphrase, and the store over them. */
const makeStore = Effect.gen(function* () {
  const config = yield* BucketConfig.pipe(
    Effect.mapError(
      (cause) => new StateStoreError({ message: `The state bucket's config: ${cause.message}` }),
    ),
  );
  const http = yield* HttpClient.HttpClient;
  const credentials = {
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    sessionToken: undefined,
    region: config.region,
  };
  const run = <A, E>(effect: Effect.Effect<A, E, S3Context>): Effect.Effect<A, StateStoreError> =>
    effect.pipe(
      Effect.provideService(Credentials, Effect.succeed(credentials)),
      Effect.provideService(Endpoint, Effect.succeed(config.endpoint)),
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.mapError(
        (cause) =>
          new StateStoreError({
            message: `S3 state bucket '${config.bucket}': ${cause instanceof Error ? cause.message : String(cause)}`,
            ...(cause instanceof Error ? { cause } : {}),
          }),
      ),
      withoutClientDebugLogs,
    );
  const objects = s3Objects(config.bucket, run);
  const encryption = yield* StateEncryption;
  const codec = makeSealingCodec(encryption);
  const store = yield* makeBucketState({
    id: "s3",
    label: "S3",
    prefix: config.prefix,
    objects: Effect.succeed(objects),
    codec,
  });
  // Reads nothing until it is used: only a migration does.
  const localStore = yield* makeLocalState();
  return {
    ...store,
    migrate: makeMigrate({ objects, codec, prefix: config.prefix, local: localStore }),
  } satisfies typeof store;
});

/**
 * The bucket store: what a stack passes as `state`. The first state operation reads the config and opens the
 * bucket, which must exist; nothing is created. A deploy holds the stage's lease (`__lease__.json`, written with
 * conditional puts) until it ends, so a second deploy of the stage fails at once. `alchemy state migrate --rollback`
 * moves stages to {@link local} for an outage of the bucket, and `alchemy state migrate` brings them back.
 */
export const bucket = Layer.effect(
  State,
  Effect.gen(function* () {
    // The lease lives as long as this layer; the store is made on the first operation, maybe in a shorter scope.
    const scope = yield* Effect.scope;
    const context = yield* Effect.context<
      | HttpClient.HttpClient
      | SecureRandom.SecureRandom
      | FileSystem.FileSystem
      | Path.Path
      | StateEncryption
    >();
    return yield* Effect.cached(
      Scope.provide(makeStore, scope).pipe(Effect.orDie, Effect.provideContext(context)),
    );
  }),
).pipe(Layer.provide(passphraseEncryption()), Layer.orDie);

/**
 * The break-glass store for a stage that {@link bucket} normally holds: `.alchemy/state` on this computer, secrets
 * sealed with the same passphrase. Only for while the bucket is out of reach; it has no lock.
 */
export const local = localState().pipe(Layer.provide(passphraseEncryption()), Layer.orDie);
