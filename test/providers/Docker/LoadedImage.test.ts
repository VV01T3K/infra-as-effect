import { describe, expect } from "bun:test";
import { DockerEnvironment, DockerLive } from "@alchemy.run/docker/Docker";
import * as Test from "@alchemy.run/test/Bun";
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
import {
  ImageTransferFailed,
  LoadedImage,
  LoadedImageProvider,
  SourceNotLocal,
  streamImageTransfer,
} from "../../../src/providers/Docker/LoadedImage.ts";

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
      const bin = yield* fakeDocker(`
if [ "$3" = "save" ]; then
  printf 'archive-bytes'
  exec 1>&-
  sleep 0.1
  echo "disk read error" >&2
  exit 3
elif [ "$3" = "load" ]; then
  cat >/dev/null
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

describe("LoadedImageProvider", () => {
  test(
    "fails with SourceNotLocal when the default context is not a unix socket",
    Effect.gen(function* () {
      const bin = yield* fakeDocker(`
if [ "$1" = "context" ] && [ "$2" = "inspect" ] && [ "$3" = "default" ]; then
  echo "$DOCKER_HOST"
else
  echo "unexpected args: $*" >&2
  exit 9
fi`);

      const providerLayer = LoadedImageProvider.pipe(
        Layer.provide(DockerLive),
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ DOCKER_BIN: bin }))),
      );
      const services = yield* Layer.build(providerLayer);
      const provider = yield* Effect.provideContext(LoadedImage.Provider, services);

      const error = yield* provider
        .reconcile({
          id: "img-remote",
          fqn: "img-remote",
          instanceId: "img-remote",
          news: { image: "app:1", context: "guest" },
          olds: undefined,
          output: undefined,
          session: noopSession,
          bindings: [],
        })
        .pipe(
          Effect.provideService(DockerEnvironment, { DOCKER_HOST: "ssh://root@remote" }),
          Effect.flip,
        );

      expect(error).toBeInstanceOf(SourceNotLocal);
      if (Schema.is(SourceNotLocal)(error)) {
        expect(error.host).toBe("ssh://root@remote");
      }
    }).pipe(
      Effect.provideService(Stack, {
        name: "loaded-image-test",
        stage: "test",
        resources: {},
        bindings: {},
        actions: {},
      }),
      Effect.provideService(Stage, "test"),
    ),
  );
});
