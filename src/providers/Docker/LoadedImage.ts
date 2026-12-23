import {
  Docker,
  DockerEnvironment,
  dockerContextName,
  dockerPhysicalName,
} from "@alchemy.run/docker/Docker";
import { hashDirectory } from "alchemy/Command/Memo";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import type { Providers } from "./Providers.ts";

/** `docker save` here or `docker load` in the target engine failed while an image streamed from one to the other. */
export class ImageTransferFailed extends Schema.TaggedError<
  ImageTransferFailed,
  { readonly brand: unique symbol }
>()("ImageTransferFailed", {
  /** The target engine's context. */
  context: Schema.String,
  /** How `docker save` ended, and what it said. */
  save: Schema.String,
  /** How `docker load` ended, and what it said. */
  load: Schema.String,
}) {
  override get message(): string {
    return `loading an image into ${this.context} failed: docker save ${this.save}; docker load ${this.load}`;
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

/** An upstream image, pinned by tag and digest (`tag` is `<tag>@sha256:<digest>`). */
export interface PinnedImage {
  readonly name: string;
  readonly tag: string;
}

/** An image of our own: the directory its `Dockerfile` is in. */
export interface BuiltImage {
  readonly build: string;
}

export interface LoadedImageProps {
  /**
   * What to load. A new digest, or a changed file in the directory, loads a new copy and removes the old one once
   * nothing runs it.
   */
  image: PinnedImage | BuiltImage;
  /** The engine to load it into: a `Docker.Context` (`host=ssh://root@<guest>`) or a context's name. */
  context: Docker.ContextRef;
}

export interface LoadedImageAttributes {
  /** The image's reference in the target engine, unique to this resource: pass it, or the resource, to a container. */
  imageRef: string;
  /** The image's id in the target engine. */
  imageId: string;
  /** What it was loaded from: the pinned reference, or the hash of the directory's files. */
  source: string;
  /** The target engine's context. */
  context: string;
}

/**
 * An image in an engine that pulls from no registry: pulled or built in this computer's Docker (its `default` context,
 * `DOCKER_HOST` included), then copied over (`docker save` here, `docker load` there). The copy gets a reference of its
 * own for a `Docker.Container` in that engine.
 *
 * Only a copy still to be loaded needs this computer's Docker: a plan compares digests and files, so it is the same on
 * every computer, whatever images that one has (docs/decisions.md).
 *
 * New content loads a new copy under a new reference, which replaces the containers that run it. Removing the
 * resource removes its reference, and the image unless something else uses it.
 *
 * @example
 * ```typescript
 * const guest = yield* Docker.Context("guest", { docker: "host=ssh://root@10.0.0.5" });
 * const image = yield* LoadedImage("app-image", {
 *   image: { name: "docker.io/library/app", tag: "1.2.3@sha256:..." },
 *   context: guest,
 * });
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

export const LoadedImage = Resource<LoadedImage>("DockerSsh.LoadedImage");

const refOf = (image: PinnedImage) => `${image.name}:${image.tag}`;

/** What the image is, wherever it is: its pinned reference, or the hash of every file it is built from. */
const sourceOf = (image: LoadedImageProps["image"]) =>
  "build" in image
    ? hashDirectory({ cwd: image.build, memo: { include: ["**/*"], exclude: [] } })
    : Effect.succeed(refOf(image));

/** This computer's engine: where images are pulled and built, whatever context the environment selects. */
const local = "default";

/** The context's name, `default` for this computer's engine. */
const contextOf = (context: Docker.ContextRef): string => dockerContextName(context) ?? local;

/** The copy's reference in the target engine: a name unique to the resource and its instance. */
const imageRefOf = (id: string, instanceId: string) =>
  dockerPhysicalName(id, undefined, instanceId).pipe(Effect.map((name) => `${name}:latest`));

/** How long a process may take to exit once it is told to stop. */
const forceKillAfter = "2 seconds";

/** How long `save` may take to exit after `load` read the whole archive. */
const saveExitAfterLoad = "5 seconds";

const succeeded = (status: ChildProcessSpawner.ExitStatus | undefined): boolean =>
  status !== undefined && Predicate.isTagged(status, "Exited") && status.code === 0;

/** How a process ended, and what it said. */
const describe = (status: ChildProcessSpawner.ExitStatus | undefined, output: string): string => {
  const ended =
    status === undefined
      ? "was stopped once load had ended"
      : Predicate.isTagged(status, "Exited")
        ? `exited ${status.code}`
        : `was killed by ${status.signal}`;
  const said = Str.trim(output);
  return said === "" ? ended : `${ended}: ${said}`;
};

const text = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(Stream.decodeText(), Stream.mkString);

/**
 * Streams `docker save` on `sourceContext` into `docker load` on `targetContext`, with no archive on disk; returns
 * what `load` printed. Fails when either fails. Once `load` has ended nothing reads what `save` writes, so a `save`
 * still running is stopped: at once when `load` failed, after `saveExitAfterLoad` when it succeeded.
 */
export const streamImageTransfer = Effect.fnUntraced(function* (options: {
  readonly bin: string;
  readonly env: Readonly<Record<string, string>>;
  readonly sourceContext: string;
  readonly sourceId: string;
  readonly targetContext: string;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { bin, env, sourceContext, sourceId, targetContext } = options;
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
  const load = yield* spawner.spawn(
    ChildProcess.make(bin, ["--context", targetContext, "load"], {
      stdin: save.stdout,
      stdout: "pipe",
      stderr: "pipe",
      env,
      extendEnv: true,
      forceKillAfter,
    }),
  );
  const saveStderr = yield* text(save.stderr).pipe(Effect.forkChild);
  const [loadStatus, loadStdout, loadStderr] = yield* Effect.all(
    [load.exitStatus, text(load.stdout), text(load.stderr)],
    { concurrency: "unbounded" },
  );
  const saveStatus = yield* save.exitStatus.pipe(
    Effect.timeoutOption(succeeded(loadStatus) ? saveExitAfterLoad : "0 millis"),
    Effect.flatMap(
      Option.match({
        onSome: Effect.succeed,
        onNone: () => save.kill({ forceKillAfter }).pipe(Effect.ignore, Effect.as(undefined)),
      }),
    ),
  );
  if (succeeded(loadStatus) && succeeded(saveStatus)) return loadStdout;
  const saveOutput = yield* Fiber.join(saveStderr).pipe(Effect.orElseSucceed(() => ""));
  return yield* ImageTransferFailed.make({
    context: targetContext,
    save: describe(saveStatus, saveOutput),
    load: describe(loadStatus, loadStderr || loadStdout),
  });
}, Effect.scoped);

export const LoadedImageProvider = Provider.effect(
  LoadedImage,
  Effect.gen(function* () {
    const docker = yield* Docker;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const bin = yield* Config.String("DOCKER_BIN").pipe(Effect.orElseSucceed(() => "docker"));

    /** The id of the image `ref` names in `context`, or `undefined` if it names none. */
    const idOf = (ref: string, context?: string) =>
      docker.image.inspect(ref, context).pipe(
        Effect.map((image) => image.Id),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
      );

    // An engine `DOCKER_HOST` names is borrowed (CI's): what is pulled there for a copy goes again, or it would fill up.
    const borrowed = yield* Config.String("DOCKER_HOST").pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    /** The ids of upstream images here, each pulled unless it is here already. Shared, so none goes during a copy. */
    const pulled = yield* RcMap.make({
      lookup: Effect.fnUntraced(function* (ref: string) {
        const here = yield* idOf(ref, local);
        if (here !== undefined) return here;
        yield* Effect.acquireRelease(docker.image.pull(ref, undefined, local), () =>
          borrowed ? docker.image.remove(ref, false, local).pipe(Effect.orDie) : Effect.void,
        );
        return (yield* docker.image.inspect(ref, local)).Id;
      }),
    });

    /** Pulls or builds the image here, unless it is here already; its id, for the enclosing scope. */
    const fetch = Effect.fnUntraced(function* (image: LoadedImageProps["image"], imageRef: string) {
      if ("build" in image) {
        const tag = `${imageRef}-build`;
        yield* Effect.acquireRelease(
          docker.run([
            "--context",
            local,
            "build",
            "--quiet",
            "--provenance=false",
            "--tag",
            tag,
            image.build,
          ]),
          // What was built stays in the build cache.
          () => docker.image.remove(tag, false, local).pipe(Effect.orDie),
        );
        return (yield* docker.image.inspect(tag, local)).Id;
      }
      return yield* RcMap.get(pulled, refOf(image));
    });

    /** Copies `image` into `context` and names it `imageRef` there; returns its id there. */
    const load = Effect.fnUntraced(function* (
      image: LoadedImageProps["image"],
      context: string,
      imageRef: string,
    ) {
      const sourceId = yield* fetch(image, imageRef);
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
    }, Effect.scoped);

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
          source: output?.source ?? "",
          context,
        };
        return attributes;
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        // Its engine changes in this deploy.
        if (!isResolved(news)) return { action: "replace" } as const;
        if (contextOf(olds.context) !== contextOf(news.context)) {
          return { action: "replace" } as const;
        }
        if (output === undefined) return undefined;
        const source = yield* sourceOf(news.image);
        if (source !== output.source) return { action: "replace" } as const;
        if ((yield* idOf(output.imageRef, output.context)) !== output.imageId) {
          return { action: "update" } as const;
        }
        return { action: "noop" } as const;
      }),

      reconcile: Effect.fn(function* ({ id, instanceId, news, output }) {
        const context = contextOf(news.context);
        const imageRef = output?.imageRef ?? (yield* imageRefOf(id, instanceId));
        const source = yield* sourceOf(news.image);
        const present = yield* idOf(imageRef, context);
        // Loaded already when the reference still names what an earlier deploy loaded from this source.
        const imageId =
          present !== undefined && output?.source === source && output.imageId === present
            ? present
            : yield* load(news.image, context, imageRef);
        const attributes: LoadedImageAttributes = { imageRef, imageId, source, context };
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
