import * as Docker from "@alchemy.run/docker";
import type { Docker as DockerEngine } from "@alchemy.run/docker/Docker";
import type { Input } from "alchemy/Input";
import type * as Output from "alchemy/Output";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import type * as Redacted from "effect/Redacted";
import { quote } from "./lib/Ssh/SshClient.ts";
import { LoadedImage } from "./providers/Docker/LoadedImage.ts";
import * as Host from "./providers/Host/index.ts";

/** A machine or guest a component runs on: its files over SSH, its containers in its Docker engine. */
export interface Target {
  /** SSH destination, as its `@cert-authority` line names it: where `Host` resources write. */
  readonly host: string;
  /** Its Docker engine, over the same SSH connection: a `Docker.Context` with `host=ssh://root@<host>`. */
  readonly context: Input<DockerEngine.ContextRef>;
}

/** A value known now, or once a resource it comes from is deployed. */
export type Value<A> = A | Output.Output<A>;

/** An upstream image, pinned by tag and digest (`tag` is `<tag>@sha256:<digest>`). */
export interface PinnedImage {
  readonly name: string;
  readonly tag: string;
}

/**
 * Puts a pinned image into the target's engine: pulled into this computer's Docker, then loaded over SSH. Guests
 * never pull: dev guests have no way out, and lab guests need no registry login.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const pinnedImage = (id: string, image: PinnedImage, target: Target) =>
  Effect.gen(function* () {
    const pulled = yield* Docker.RemoteImage(`${id}-pulled`, {
      name: image.name,
      tag: image.tag,
      alwaysPull: false,
      context: "default",
    });
    return yield* LoadedImage(id, { image: pulled, context: target.context });
  });

/**
 * A component's directory on the target. Its files name the returned `host`, to be written after it and removed
 * before it; removing it removes empty directories only.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const directory = (
  id: string,
  target: Pick<Target, "host">,
  path: string,
  subdirectories: ReadonlyArray<string> = [],
) => {
  // Deepest first, so `rmdir` empties the directory before removing it.
  const all = [...Arr.map(subdirectories, (name) => `${path}/${name}`), path];
  const quoted = Arr.join(Arr.map(all, quote), " ");
  return Host.Command(id, {
    host: target.host,
    run: `mkdir -p ${quoted}`,
    check: Arr.join(
      Arr.map(all, (dir) => `[ -d ${quote(dir)} ]`),
      " && ",
    ),
    undo: `rmdir ${quoted}`,
  });
};

/**
 * Secrets for a container, never in its environment (docs/decisions.md): each a file in `path`, a folder on the target
 * only root may enter, and mounted read only at `/run/secrets/<name>`, so any user in the container may read it.
 * `path` must be outside every folder a container mounts. A file mounted alone keeps its old content when a deploy
 * replaces it, so each file's revision is a label: a new one replaces the container.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const secretFiles = (
  id: string,
  target: Pick<Target, "host">,
  path: string,
  secrets: Readonly<Record<string, Input<Redacted.Redacted>>>,
) =>
  Effect.gen(function* () {
    const folder = yield* Host.Command(id, {
      host: target.host,
      run: `mkdir -p ${quote(path)} && chown 0:0 ${quote(path)} && chmod 0700 ${quote(path)}`,
      check: `[ "$(stat -c '%a %u:%g' ${quote(path)} 2>/dev/null)" = "700 0:0" ]`,
      undo: `rmdir ${quote(path)}`,
    });
    const files = yield* Effect.forEach(
      Record.toEntries(secrets),
      ([name, content]) =>
        Host.File(`${id}-${name}`, {
          host: folder.host,
          path: `${path}/${name}`,
          content,
          mode: "0444",
        }).pipe(Effect.map((file) => ({ name, file }))),
      { concurrency: 1 },
    );
    return {
      volumes: Arr.map(files, ({ name, file }) => ({
        hostPath: file.path,
        containerPath: `/run/secrets/${name}`,
        readOnly: true,
      })),
      labels: Record.fromEntries(
        Arr.map(files, ({ name, file }) => [
          `infra-as-effect.secret-${name}-revision`,
          file.revision,
        ]),
      ),
    };
  });
