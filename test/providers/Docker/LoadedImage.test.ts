import { describe, expect } from "bun:test";
import { DockerLive } from "@alchemy.run/docker/Docker";
import { noopSession } from "alchemy/Report";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Process from "../../../src/lib/Process.ts";
import {
  ImageTransferFailed,
  LoadedImage,
  LoadedImageProvider,
  type LoadedImageProps,
  streamImageTransfer,
} from "../../../src/providers/Docker/LoadedImage.ts";
import * as Test from "../../fixtures/Harness.ts";

const { test } = Test.make({ providers: Layer.empty });

/** Creates an executable fake `docker` script in a scoped temp directory. */
const fakeDocker = Effect.fnUntraced(function* (script: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "iae-fake-docker-" });
  const bin = path.join(dir, "docker");
  yield* fs.writeFileString(bin, `#!/bin/sh\nset -eu\n${script}\n`, { mode: 0o755 });
  return bin;
});

describe("LoadedImage.streamImageTransfer", () => {
  test(
    "streams bytes from save into load and returns load stdout",
    Effect.gen(function* () {
      const bin = yield* fakeDocker(`
if [ "$3" = "save" ]; then
  printf 'tar-payload-%s-%s' "$2" "$4"
elif [ "$3" = "load" ]; then
  got=$(cat)
  if [ "$got" != "tar-payload-default-sha256:abc" ]; then
    echo "unexpected payload: $got" >&2
    exit 9
  fi
  echo "Loaded image ID: sha256:abc"
else
  exit 2
fi`);

      const out = yield* streamImageTransfer({
        bin,
        env: {},
        sourceContext: "default",
        sourceId: "sha256:abc",
        targetContext: "guest",
      });

      expect(Str.trim(out)).toBe("Loaded image ID: sha256:abc");
    }),
  );

  test(
    "stops save and reports load error when load fails early without hanging",
    Effect.gen(function* () {
      const bin = yield* fakeDocker(`
if [ "$3" = "save" ]; then
  dd if=/dev/zero bs=1M count=200 status=none
elif [ "$3" = "load" ]; then
  echo "Permission denied (publickey)" >&2
  exit 1
fi`);

      const error = yield* streamImageTransfer({
        bin,
        env: {},
        sourceContext: "default",
        sourceId: "sha256:abc",
        targetContext: "guest",
      }).pipe(Effect.flip);

      expect(error).toBeInstanceOf(ImageTransferFailed);
      if (Schema.is(ImageTransferFailed)(error)) {
        expect(error.context).toBe("guest");
        expect(error.load).toBe("exited 1: Permission denied (publickey)");
      }
    }),
  );

  test(
    "preserves late save failure after stream EOF even when load exits zero",
    Effect.gen(function* () {
      // "ended" is open for writing until load has exited: save fails only after that.
      const bin = yield* fakeDocker(`
ended="$(dirname "$0")/ended"
if [ "$3" = "save" ]; then
  mkfifo "$ended"
  printf 'archive-bytes'
  exec 1>&-
  read -r _ < "$ended" || true
  echo "disk read error" >&2
  exit 3
elif [ "$3" = "load" ]; then
  cat >/dev/null
  exec 9>"$ended"
  echo "Loaded image ID: sha256:abc"
fi`);

      const error = yield* streamImageTransfer({
        bin,
        env: {},
        sourceContext: "default",
        sourceId: "sha256:abc",
        targetContext: "guest",
      }).pipe(Effect.flip);

      expect(error).toBeInstanceOf(ImageTransferFailed);
      if (Schema.is(ImageTransferFailed)(error)) {
        expect(error.save).toBe("exited 3: disk read error");
        expect(error.load).toBe("exited 0: Loaded image ID: sha256:abc");
      }
    }),
  );
});

/** The provider with `env` as its process environment. */
const providerWith = (env: Readonly<Record<string, string>>) =>
  LoadedImageProvider.pipe(
    Layer.provide(DockerLive),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))),
    Layer.build,
    Effect.flatMap((services) => Effect.provideContext(LoadedImage.Provider, services)),
  );

/** The stack a resource is named in. */
const inStack = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provideService(Stack, {
      name: "loaded-image-test",
      stage: "test",
      resources: {},
      bindings: {},
      actions: {},
    }),
    Effect.provideService(Stage, "test"),
  );

describe("LoadedImageProvider", () => {
  test(
    "plans from digests and files, without asking this computer's Docker",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "iae-image-" });
      yield* fs.writeFileString(path.join(directory, "Dockerfile"), "FROM scratch\n");
      // The guest has the image; any other command, one here above all, fails the plan.
      const bin = yield* fakeDocker(`
if [ "$*" = "--context guest image inspect copy:latest" ]; then
  echo '[{"Id":"sha256:abc"}]'
else
  echo "unexpected args: $*" >&2
  exit 9
fi`);
      const provider = yield* providerWith({ DOCKER_BIN: bin });
      const plan = (source: string, image: LoadedImageProps["image"]) =>
        Effect.fromNullishOr(
          provider.diff?.({
            id: "copy",
            fqn: "copy",
            instanceId: "copy",
            olds: { image, context: "guest" },
            news: { image, context: "guest" },
            output: { imageRef: "copy:latest", imageId: "sha256:abc", source, context: "guest" },
            oldBindings: [],
            newBindings: [],
          }),
        ).pipe(
          Effect.flatten,
          Effect.map((difference) => difference?.action),
        );

      const pinned = { name: "docker.io/library/app", tag: "1@sha256:abc" };
      const planned = yield* Effect.all(
        {
          same: plan("docker.io/library/app:1@sha256:abc", pinned),
          newDigest: plan("docker.io/library/app:1@sha256:old", pinned),
          newFiles: plan("the hash of other files", { build: directory }),
        },
        { concurrency: 1 },
      );
      expect(planned).toEqual({ same: "noop", newDigest: "replace", newFiles: "replace" });
    }).pipe(inStack),
  );

  test(
    "removes what it pulled into an engine DOCKER_HOST names, once every copy of it is made, and keeps it in its own",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const ref = "docker.io/library/app:1@sha256:abc";
      const runs = Effect.fnUntraced(function* (env: Readonly<Record<string, string>>) {
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "iae-image-" });
        const pulled = path.join(directory, "pulled");
        const log = path.join(directory, "log");
        const first = path.join(directory, "first");
        const both = path.join(directory, "both");
        // The first save waits for the second, so both copies are under way at once.
        const bin = yield* fakeDocker(`
case "$*" in
  "--context default image inspect ${ref}")
    if [ -e ${pulled} ]; then echo '[{"Id":"sha256:abc"}]'; else echo "Error: No such image: ${ref}" >&2; exit 1; fi ;;
  "--context default pull ${ref}" | "--context default image pull ${ref}") touch ${pulled}; echo pull >> ${log} ;;
  "--context default save sha256:abc") 
    [ -e ${pulled} ]
    if mkdir ${first} 2>/dev/null; then cat ${both}; else : > ${both}; fi
    echo archive ;;
  "--context guest"*" load") cat > /dev/null; echo "Loaded image ID: sha256:abc"; echo load >> ${log} ;;
  "--context default image rm ${ref}") rm ${pulled}; echo remove >> ${log} ;;
  "--context guest"*" image inspect "*) echo "Error: No such image" >&2; exit 1 ;;
  "--context guest"*" tag "*) ;;
  *) echo "unexpected args: $*" >&2; exit 9 ;;
esac`);
        yield* Process.run("mkfifo", [both]);
        const provider = yield* providerWith({ DOCKER_BIN: bin, ...env });
        yield* Effect.forEach(
          ["guest1", "guest2"],
          (context) =>
            provider.reconcile({
              id: context,
              fqn: context,
              instanceId: context,
              news: { image: { name: "docker.io/library/app", tag: "1@sha256:abc" }, context },
              olds: undefined,
              output: undefined,
              session: noopSession,
              bindings: [],
            }),
          { concurrency: 2, discard: true },
        );
        const logged = yield* fs.readFileString(log);
        return Str.split(Str.trim(logged), "\n");
      }, Effect.scoped);

      const borrowed = yield* runs({ DOCKER_HOST: "ssh://root@guest" });
      expect(borrowed).toEqual(["pull", "load", "load", "remove"]);
      const own = yield* runs({});
      expect(own).toEqual(["pull", "load", "load"]);
    }).pipe(inStack),
  );
});
