import {
  Docker,
  DockerEnvironment,
  dockerContextName,
  dockerPhysicalName,
} from "@alchemy.run/docker/Docker";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import type { Providers } from "./Providers.ts";

/** Termination status and captured output of one side of a streamed image transfer. */
export const ProcessOutcome = Schema.Struct({
  context: Schema.String,
  exitCode: Schema.optional(Schema.Int),
  signal: Schema.optional(Schema.String),
  output: Schema.String,
  terminated: Schema.Boolean,
});
export type ProcessOutcome = typeof ProcessOutcome.Type;

const formatOutcome = (step: "save" | "load", outcome: ProcessOutcome): string => {
  const status = outcome.terminated
    ? outcome.exitCode !== undefined && outcome.exitCode !== 0
      ? `terminated after peer stopped (exited ${outcome.exitCode})`
      : "terminated after peer stopped"
    : outcome.signal !== undefined
      ? `killed by ${outcome.signal}`
      : outcome.exitCode !== undefined
        ? `exited ${outcome.exitCode}`
        : "failed";
  return `docker ${step} (${outcome.context}) ${status}: ${outcome.output || "no output"}`;
};

/** `docker save` or `docker load` failed while streaming an image into another engine. */
export class ImageTransferFailed extends Schema.TaggedError<
  ImageTransferFailed,
  { readonly brand: unique symbol }
>()("ImageTransferFailed", {
  step: Schema.Literals(["save", "load"]),
  context: Schema.String,
  exitCode: Schema.optional(Schema.Int),
  signal: Schema.optional(Schema.String),
  output: Schema.String,
  save: ProcessOutcome,
  load: ProcessOutcome,
}) {
  override get message(): string {
    const primary = formatOutcome(this.step, this.step === "save" ? this.save : this.load);
    const otherStep = this.step === "save" ? "load" : "save";
    const other = this.step === "save" ? this.load : this.save;
    const includeOther =
      (!other.terminated && (other.exitCode !== 0 || other.signal !== undefined)) ||
      (other.terminated &&
        (other.output !== "" || (other.exitCode !== undefined && other.exitCode !== 0)));
    return includeOther ? `${primary}; ${formatOutcome(otherStep, other)}` : primary;
  }
}

/** `docker load` did not say which image it loaded. */
export class UnexpectedLoadOutput extends Schema.TaggedError<
  UnexpectedLoadOutput,
  { readonly brand: unique symbol }
>()("UnexpectedLoadOutput", {
  context: Schema.String,
  output: Schema.String,
}) {
  override get message(): string {
    return `docker load into ${this.context} did not name the image it loaded: ${this.output}`;
  }
}

/** The `default` context, which names this computer's engine, names another one (`DOCKER_HOST`). */
export class SourceNotLocal extends Schema.TaggedError<
  SourceNotLocal,
  { readonly brand: unique symbol }
>()("SourceNotLocal", {
  host: Schema.String,
}) {
  override get message(): string {
    return `a loaded image comes from this computer's engine, but Docker's default context is ${this.host} (DOCKER_HOST): expected a unix socket`;
  }
}

export interface LoadedImageProps {
  /**
   * The image in this computer's Docker: a reference (`alpine:3.24`, an image id), or a `Docker.Image`. Another
   * image, or new content under the same reference, loads a new copy and removes the old one once nothing runs it.
   */
  image: string | { imageRef: string; imageId?: string };
  /** The engine to load it into: a `Docker.Context` (`host=ssh://root@<guest>`) or a context's name. */
  context: Docker.ContextRef;
}

export interface LoadedImageAttributes {
  /** The image's reference in the target engine, unique to this resource: pass it, or the resource, to a container. */
  imageRef: string;
  /** The image's id in the target engine. */
  imageId: string;
  /** The id of the image it was loaded from, in this computer's Docker. */
  sourceId: string;
  /** The target engine's context. */
  context: string;
}

/**
 * An image from this computer's Docker, loaded into another engine without a registry (`docker save` here,
 * `docker load` there). The copy gets a reference of its own for a `Docker.Container` in that engine.
 *
 * New content loads a new copy under a new reference, which replaces the containers that run it. Removing the
 * resource removes its reference, and the image unless something else uses it.
 *
 * @example
 * ```typescript
 * const guest = yield* Docker.Context("guest", { docker: "host=ssh://root@10.0.0.5" });
 * const image = yield* LoadedImage("app-image", { image: "app:1.2.3", context: guest });
 * yield* Docker.Container("app", { image, context: guest, dnsSearch: ["."] });
 * ```
 */
export interface LoadedImage extends Resource<
  "DockerSsh.LoadedImage",
  LoadedImageProps,
  LoadedImageAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const LoadedImage = Resource<LoadedImage>("DockerSsh.LoadedImage");

/** What names the source image here: its id when known, else its reference. */
const sourceRef = (image: LoadedImageProps["image"]): string =>
  typeof image === "string" ? image : (image.imageId ?? image.imageRef);

/** This computer's engine: the source of every copy, whatever context the environment selects. */
const local = "default";

/** The context's name, `default` for this computer's engine. */
const contextOf = (context: Docker.ContextRef): string => dockerContextName(context) ?? local;

/** The copy's reference in the target engine: a name unique to the resource and its instance. */
const imageRefOf = (id: string, instanceId: string) =>
  dockerPhysicalName(id, undefined, instanceId).pipe(Effect.map((name) => `${name}:latest`));

const defaultForceKillAfter: Duration.Input = "2 seconds";
const defaultStreamDrainTimeout: Duration.Input = "50 millis";
const defaultSaveExitGrace: Duration.Input = "200 millis";

const isZeroExit = (status: ChildProcessSpawner.ExitStatus): boolean =>
  Predicate.isTagged(status, "Exited") && status.code === 0;

const outcomeOf = (
  context: string,
  status: ChildProcessSpawner.ExitStatus | undefined,
  output: string,
  terminated: boolean,
): ProcessOutcome => ({
  context,
  ...(status !== undefined && Predicate.isTagged(status, "Exited")
    ? { exitCode: status.code }
    : {}),
  ...(status !== undefined && Predicate.isTagged(status, "Signaled")
    ? { signal: status.signal }
    : {}),
  output,
  terminated,
});

/**
 * Streams `docker save` on `sourceContext` directly into `docker load` on `targetContext` without buffering a tar
 * file on disk. Detects early `load` termination whenever the producer stream is still open or backpressured (small
 * payloads that fit inside the OS pipe buffer can finish before `load` exits and are validated by the caller).
 */
export const streamImageTransfer = Effect.fnUntraced(function* (options: {
  readonly bin: string;
  readonly env: Readonly<Record<string, string>>;
  readonly sourceContext: string;
  readonly sourceId: string;
  readonly targetContext: string;
  readonly forceKillAfter?: Duration.Input;
  readonly saveExitGrace?: Duration.Input;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { bin, env, sourceContext, sourceId, targetContext } = options;
  const forceKillAfter = options.forceKillAfter ?? defaultForceKillAfter;
  const saveExitGrace = options.saveExitGrace ?? defaultSaveExitGrace;
  // By id: the archive names no reference, so loading it adds none besides `imageRef`.
  const save = yield* spawner.spawn(
    ChildProcess.make(bin, ["--context", sourceContext, "save", sourceId], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env,
      extendEnv: true,
      forceKillAfter,
    }),
  );
  // Track whether the producer stream reached EOF before the pipe into `load` aborted (e.g. `EPIPE`
  // when `load` stops early on a backpressured transfer): the concatenated tail runs only on EOF.
  const streamOutcome = yield* Deferred.make<"completed" | "aborted">();
  const archive = save.stdout.pipe(
    Stream.concat(
      Deferred.succeed(streamOutcome, "completed").pipe(Stream.fromEffect, Stream.drain),
    ),
    Stream.onExit(() => Deferred.succeed(streamOutcome, "aborted")),
  );
  const loader = yield* spawner.spawn(
    ChildProcess.make(bin, ["--context", targetContext, "load"], {
      stdin: archive,
      stdout: "pipe",
      stderr: "pipe",
      env,
      extendEnv: true,
      forceKillAfter,
    }),
  );
  const saveStderrFiber = yield* save.stderr.pipe(
    Stream.decodeText(),
    Stream.mkString,
    Effect.forkChild,
  );
  const saveStatusFiber = yield* save.exitStatus.pipe(Effect.forkChild);
  const [loadStatus, loadStdout, loadStderr] = yield* Effect.all(
    [
      loader.exitStatus,
      loader.stdout.pipe(Stream.decodeText(), Stream.mkString),
      loader.stderr.pipe(Stream.decodeText(), Stream.mkString),
    ],
    { concurrency: "unbounded" },
  );
  const loadOutput = Str.trim(loadStderr) || Str.trim(loadStdout);

  // When `save.stdout` already reached EOF, `streamOutcome` is `"completed"`; when `load` exited
  // early while `save` was still writing, `EPIPE` aborts promptly and the short bound avoids
  // hanging on a silent producer.
  const completed =
    (yield* Deferred.await(streamOutcome).pipe(
      Effect.timeoutOption(defaultStreamDrainTimeout),
      Effect.map(Option.getOrElse(() => "aborted" as const)),
    )) === "completed";

  const collectSave = (mode: "wait" | "graceThenKill" | "killNow") =>
    Effect.gen(function* () {
      let terminated = false;
      if (mode === "graceThenKill") {
        const exitedInTime = yield* Fiber.join(saveStatusFiber).pipe(
          Effect.result,
          Effect.timeoutOption(saveExitGrace),
        );
        if (Option.isNone(exitedInTime)) {
          terminated = true;
          yield* save.kill({ forceKillAfter }).pipe(Effect.ignore);
        }
      } else if (mode === "killNow") {
        const polled = yield* Effect.sync(() => saveStatusFiber.pollUnsafe());
        if (polled === undefined) {
          terminated = true;
          yield* save.kill({ forceKillAfter }).pipe(Effect.ignore);
        }
      }
      const [saveStatusResult, saveStderr] = yield* Effect.all(
        [
          Fiber.join(saveStatusFiber).pipe(Effect.result),
          Fiber.join(saveStderrFiber).pipe(Effect.orElseSucceed(() => "")),
        ],
        { concurrency: "unbounded" },
      );
      const saveStatus = Result.isSuccess(saveStatusResult) ? saveStatusResult.success : undefined;
      const saveError = Result.isFailure(saveStatusResult) ? saveStatusResult.failure.message : "";
      return {
        status: saveStatus,
        outcome: outcomeOf(
          sourceContext,
          saveStatus,
          Str.trim(saveStderr) || saveError,
          terminated,
        ),
      };
    });

  if (isZeroExit(loadStatus) && completed) {
    const saveResult = yield* collectSave("wait");
    if (saveResult.status !== undefined && isZeroExit(saveResult.status)) {
      return loadStdout;
    }
    const loadOutcome = outcomeOf(targetContext, loadStatus, loadOutput, false);
    return yield* ImageTransferFailed.make({
      step: "save",
      context: sourceContext,
      exitCode: saveResult.outcome.exitCode,
      signal: saveResult.outcome.signal,
      output: saveResult.outcome.output,
      save: saveResult.outcome,
      load: loadOutcome,
    });
  }

  // Either `load` failed, or `load` exited 0 before the producer stream finished transferring.
  // When `save.stdout` already hit EOF, give `save` a brief grace window to exit on its own so we
  // preserve its real exit status while still bounding a producer that closed stdout and stayed alive.
  const saveResult = yield* collectSave(completed ? "graceThenKill" : "killNow");
  const saveFailedIndependently =
    !saveResult.outcome.terminated &&
    (saveResult.status === undefined || !isZeroExit(saveResult.status));

  const loadReason = isZeroExit(loadStatus)
    ? loadOutput !== ""
      ? `exited before the image stream finished transferring (${loadOutput})`
      : "exited before the image stream finished transferring"
    : loadOutput;
  const loadOutcome = outcomeOf(targetContext, loadStatus, loadReason, false);

  // Attribute to `save` when `save.stdout` reached EOF and `save` failed independently (e.g. a
  // source daemon broken pipe, silent non-zero exit, or signal). Otherwise attribute to `load`
  // while preserving `save`'s full outcome on the error and in the message.
  const primaryStep = completed && saveFailedIndependently ? "save" : "load";
  const primary = primaryStep === "save" ? saveResult.outcome : loadOutcome;
  return yield* ImageTransferFailed.make({
    step: primaryStep,
    context: primary.context,
    exitCode: primary.exitCode,
    signal: primary.signal,
    output: primary.output,
    save: saveResult.outcome,
    load: loadOutcome,
  });
}, Effect.scoped);

const envKey = (env: Readonly<Record<string, string>>): string =>
  Arr.join(
    Arr.map(
      Arr.sortWith(Record.toEntries(env), ([k]) => k, Order.String),
      ([k, v]) => `${k.length}:${k}=${v.length}:${v}`,
    ),
    "\0",
  );

export const LoadedImageProvider = Provider.effect(
  LoadedImage,
  Effect.gen(function* () {
    const docker = yield* Docker;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const bin = yield* Config.String("DOCKER_BIN").pipe(Effect.orElseSucceed(() => "docker"));
    const validatedEnvs = yield* Ref.make<ReadonlySet<string>>(new Set());

    /** The id of the image `ref` names in `context`, or `undefined` if it names none. */
    const idOf = (ref: string, context?: string) =>
      docker.image.inspect(ref, context).pipe(
        Effect.map((image) => image.Id),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
      );

    /** This computer's engine, as the `default` context names it: a unix socket (rootless Docker's too). */
    const localEngine = Effect.gen(function* () {
      const env = yield* DockerEnvironment;
      const key = envKey(env);
      const validated = yield* Ref.get(validatedEnvs);
      if (validated.has(key)) return undefined;
      const { stdout } = yield* docker.run([
        "context",
        "inspect",
        local,
        "--format",
        "{{.Endpoints.docker.Host}}",
      ]);
      const host = Str.trim(stdout);
      if (!Str.startsWith("unix://")(host)) {
        return yield* SourceNotLocal.make({ host });
      }
      return yield* Ref.update(validatedEnvs, (set) => new Set([...set, key]));
    });

    /** The id of the source image here; fails if there is none. */
    const sourceIdOf = (image: LoadedImageProps["image"]) =>
      localEngine.pipe(
        Effect.andThen(docker.image.inspect(sourceRef(image), local)),
        Effect.map((found) => found.Id),
      );

    /** Copies the image `sourceId` into `context` and names it `imageRef` there; returns its id there. */
    const load = Effect.fnUntraced(function* (sourceId: string, context: string, imageRef: string) {
      // Read `DockerEnvironment` per invocation, matching Alchemy's `DockerLive`.
      const env = yield* DockerEnvironment;
      const stdout = yield* streamImageTransfer({
        bin,
        env,
        sourceContext: local,
        sourceId,
        targetContext: context,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      const imageId = yield* Arr.findLast(Str.split(stdout, "\n"), (line) =>
        Str.startsWith("Loaded image ID: ")(line),
      ).pipe(
        Option.map((line) => Str.trim(Str.slice(17)(line))),
        Effect.fromOption,
        Effect.mapError(() => UnexpectedLoadOutput.make({ context, output: stdout })),
      );
      yield* docker.run(["--context", context, "tag", imageId, imageRef]);
      return imageId;
    });

    return LoadedImage.Provider.of({
      list: () => Effect.succeed([]),
      stables: ["imageRef", "context"],

      read: Effect.fn(function* ({ id, instanceId, olds, output }) {
        const imageRef = output?.imageRef ?? (yield* imageRefOf(id, instanceId));
        const context = output?.context ?? contextOf(olds.context);
        const imageId = yield* idOf(imageRef, context);
        if (imageId === undefined) return undefined;
        // The reference is unique to this resource, so an image under it is ours: left by a deploy that stopped
        // before saving its state. Not knowing its source, the next deploy loads it again.
        const attributes: LoadedImageAttributes = {
          imageRef,
          imageId,
          sourceId: output?.sourceId ?? "",
          context,
        };
        return attributes;
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        // A source this deploy builds first may come out with other content: plan a new copy.
        if (!isResolved(news)) return { action: "replace" } as const;
        if (
          contextOf(olds.context) !== contextOf(news.context) ||
          sourceRef(olds.image) !== sourceRef(news.image)
        ) {
          return { action: "replace" } as const;
        }
        if (output === undefined) return undefined;
        if ((yield* sourceIdOf(news.image)) !== output.sourceId) {
          return { action: "replace" } as const;
        }
        if ((yield* idOf(output.imageRef, output.context)) !== output.imageId) {
          return { action: "update" } as const;
        }
        return { action: "noop" } as const;
      }),

      reconcile: Effect.fn(function* ({ id, instanceId, news, output }) {
        const context = contextOf(news.context);
        const imageRef = output?.imageRef ?? (yield* imageRefOf(id, instanceId));
        const sourceId = yield* sourceIdOf(news.image);
        const present = yield* idOf(imageRef, context);
        // Loaded already when the reference still names what an earlier deploy loaded from this source.
        const imageId =
          present !== undefined && output?.sourceId === sourceId && output.imageId === present
            ? present
            : yield* load(sourceId, context, imageRef);
        const attributes: LoadedImageAttributes = { imageRef, imageId, sourceId, context };
        return attributes;
      }),

      delete: Effect.fn(function* ({ output }) {
        yield* docker.image
          .remove(output.imageRef, false, output.context)
          .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.void));
      }),
    });
  }),
);
