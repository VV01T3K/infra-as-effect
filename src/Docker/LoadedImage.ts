import { Docker, dockerContextName, dockerPhysicalName } from "@alchemy.run/docker/Docker";
// LoadedImage: an image from this computer's Docker, copied into another Docker engine with `docker save` and
// `docker load`. Guests have no registry to pull from (the dev stage's network is internal), so their images go
// over the same SSH connection as every other Docker command.
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Owner from "../Owner.ts";
import type { Providers } from "./Providers.ts";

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
 * An image from this computer's Docker, loaded into another engine without a registry: `docker save` here,
 * `docker load` there, through the engine's context (for a guest, its SSH connection). The copy gets a reference
 * of its own, so a `Docker.Container` in that engine can run it (`image: loaded`).
 *
 * Each deploy checks that the copy is still there and is still the image the reference names here. New content
 * loads a new copy under a new reference, which replaces the containers that run it; the old copy is removed
 * after them. Removing the resource removes its reference, and the image with it unless something else uses it.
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

export const LoadedImageProvider = Provider.effect(
  LoadedImage,
  Effect.gen(function* () {
    const docker = yield* Docker;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    /** The id of the image `ref` names in `context`, or `undefined` if it names none. */
    const idOf = (ref: string, context?: string) =>
      docker.image.inspect(ref, context).pipe(
        Effect.map((image) => image.Id),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
      );

    /** This computer's engine, as the `default` context names it: a unix socket (rootless Docker's too). */
    const localEngine = yield* Effect.cached(
      docker.run(["context", "inspect", local, "--format", "{{.Endpoints.docker.Host}}"]).pipe(
        Effect.flatMap(({ stdout }) => {
          const host = Str.trim(stdout);
          return Str.startsWith("unix://")(host)
            ? Effect.void
            : Effect.fail(SourceNotLocal.make({ host }));
        }),
      ),
    );

    /** The id of the source image here; fails if there is none. */
    const sourceIdOf = (image: LoadedImageProps["image"]) =>
      localEngine.pipe(
        Effect.andThen(docker.image.inspect(sourceRef(image), local)),
        Effect.map((found) => found.Id),
      );

    /** Copies the image `sourceId` into `context` and names it `imageRef` there; returns its id there. */
    const load = Effect.fnUntraced(function* (sourceId: string, context: string, imageRef: string) {
      const directory = yield* fs.makeTempDirectoryScoped({
        prefix: yield* Owner.prefix("iae-image"),
      });
      const archive = path.join(directory, "image.tar");
      // By id: the archive names no reference, so loading it adds none besides `imageRef`.
      yield* docker.run(["--context", local, "save", sourceId, "-o", archive]);
      const loaded = yield* docker.run(["--context", context, "load", "-i", archive]);
      const imageId = yield* Arr.findLast(Str.split(loaded.stdout, "\n"), (line) =>
        Str.startsWith("Loaded image ID: ")(line),
      ).pipe(
        Option.map((line) => Str.trim(Str.slice(17)(line))),
        Effect.fromOption,
        Effect.mapError(() => UnexpectedLoadOutput.make({ context, output: loaded.stdout })),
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
