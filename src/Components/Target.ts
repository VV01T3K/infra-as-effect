// What every component deploys onto, and how its images get there.
import * as Docker from "@alchemy.run/docker";
import type { Docker as DockerEngine } from "@alchemy.run/docker/Docker";
import type { Input } from "alchemy/Input";
import type * as Output from "alchemy/Output";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { LoadedImage } from "../Docker/LoadedImage.ts";
import * as Host from "../Host/index.ts";
import { quote } from "../Ssh/SshClient.ts";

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
 * Puts a pinned image into the target's engine: pulled into this computer's Docker (once; Alchemy never removes a
 * pulled image, other stacks may use it), then loaded over SSH. One way for every machine: dev guests have no way
 * out, and lab guests then need no registry login.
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
 * A directory a component keeps its files in on the target, with `subdirectories`. Its files name the returned
 * `host` so they are written after it and removed before it; removing it removes the empty directories only, so
 * a file nobody declared is never deleted with it.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const directory = (
  id: string,
  target: Target,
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
