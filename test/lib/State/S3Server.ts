// A local S3-compatible server for the state tests: RustFS in a container on this computer, its data in memory, removed
// with the scope. Names are unique per run, so parallel runs don't meet.
import * as S3 from "@distilled.cloud/s3";
import { Credentials } from "@distilled.cloud/s3/Credentials";
import { Endpoint } from "@distilled.cloud/s3/Endpoint";
import type * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Str from "effect/String";
import * as Process from "../../../src/lib/Process.ts";

/** RustFS, pinned: it answers conditional puts (If-None-Match, If-Match) as S3 does; Bucket.test.ts checks. */
export const IMAGE =
  "rustfs/rustfs:1.0.6@sha256:ee717072290bec9b11abfc0365f8310b00df1cd9b3639943edae47bdef05044a";

export interface S3Server {
  readonly endpoint: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  /** What the S3 client needs to reach the server directly, past the state store. */
  readonly context: Context.Context<Credentials | Endpoint | HttpClient.HttpClient>;
}

/** A random lowercase name part. */
export const randomId = SecureRandom.SecureRandom.pipe(
  Effect.flatMap((random) => random.uuidV4()),
  Effect.map((uuid) => Str.slice(0, 12)(Str.replaceAll("-", "")(uuid))),
);

/** Starts the server with an empty bucket; removes the container with the scope. */
export const make = Effect.gen(function* () {
  const id = yield* randomId;
  const name = `iae-state-s3-${id}`;
  const accessKeyId = `access${id}`;
  const secretAccessKey = `secret${yield* randomId}${yield* randomId}`;
  yield* Effect.acquireRelease(
    Process.run("docker", [
      "run",
      "--detach",
      "--name",
      name,
      "--label",
      "infra-as-effect.test=state",
      "--dns-search",
      ".",
      // In memory, and no anonymous volume for the image's /data.
      "--tmpfs",
      "/data:mode=1777",
      "--publish",
      "127.0.0.1::9000",
      "--env",
      `RUSTFS_ACCESS_KEY=${accessKeyId}`,
      "--env",
      `RUSTFS_SECRET_KEY=${secretAccessKey}`,
      IMAGE,
    ]),
    () => Process.run("docker", ["rm", "--force", "--volumes", name]).pipe(Effect.orDie),
  );
  const port = yield* Process.run("docker", ["port", name, "9000/tcp"]).pipe(
    Effect.map((output) => Str.split(":")(Str.trim(output)).at(-1) ?? ""),
  );
  const endpoint = `http://127.0.0.1:${port}`;
  const context = yield* Layer.build(
    Layer.mergeAll(
      FetchHttpClient.layer,
      Layer.succeed(Endpoint, Effect.succeed(endpoint)),
      Layer.succeed(
        Credentials,
        Effect.succeed({
          accessKeyId: Redacted.make(accessKeyId),
          secretAccessKey: Redacted.make(secretAccessKey),
          sessionToken: undefined,
          region: "auto",
        }),
      ),
    ),
  );
  const bucket = `state-${id}`;
  // The server takes a moment to listen.
  yield* S3.createBucket({ Bucket: bucket }).pipe(
    Effect.retry({
      schedule: Schedule.spaced("250 millis").pipe(Schedule.upTo({ duration: "30 seconds" })),
    }),
    Effect.provideContext(context),
  );
  return { endpoint, bucket, accessKeyId, secretAccessKey, context } satisfies S3Server;
});
