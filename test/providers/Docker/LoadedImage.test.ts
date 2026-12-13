import { describe, expect } from "bun:test";
import { DockerEnvironment, DockerLive } from "@alchemy.run/docker/Docker";
import * as Test from "@alchemy.run/test/Bun";
import { noopSession } from "alchemy/Report";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as Arr from "effect/Array";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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
        expect(error.step).toBe("load");
        expect(error.context).toBe("guest");
        expect(error.exitCode).toBe(1);
        expect(error.output).toContain("Permission denied");
        expect(error.load.terminated).toBe(false);
      }
    }),
  );

  test(
    "rejects detectable early zero-exit load on a backpressured stream without deadlocking",
    Effect.gen(function* () {
      const bin = yield* fakeDocker(`
if [ "$3" = "save" ]; then
  dd if=/dev/zero bs=1M count=200 status=none
elif [ "$3" = "load" ]; then
  head -c 1024 >/dev/null
  echo "Loaded image ID: sha256:abc"
fi`);

      const error = yield* streamImageTransfer({
        bin,
        env: {},
        sourceContext: "default",
        sourceId: "sha256:abc",
        targetContext: "guest",
        forceKillAfter: "100 millis",
      }).pipe(Effect.flip);

      expect(error).toBeInstanceOf(ImageTransferFailed);
      if (Schema.is(ImageTransferFailed)(error)) {
        expect(error.step).toBe("load");
        expect(error.context).toBe("guest");
        expect(error.exitCode).toBe(0);
        expect(error.output).toContain("before the image stream finished transferring");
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
        expect(error.step).toBe("save");
        expect(error.exitCode).toBe(3);
        expect(error.output).toContain("disk read error");
        expect(error.save.terminated).toBe(false);
      }
    }),
  );

  test(
    "preserves source daemon broken pipe error alongside load unexpected EOF",
    Effect.gen(function* () {
      const bin = yield* fakeDocker(`
if [ "$3" = "save" ]; then
  echo "Error response from daemon: write unix /var/run/docker.sock: broken pipe" >&2
  exit 1
elif [ "$3" = "load" ]; then
  cat >/dev/null
  echo "unexpected EOF" >&2
  exit 1
fi`);

      const error = yield* streamImageTransfer({
        bin,
        env: {},
        sourceContext: "default",
        sourceId: "sha256:missing",
        targetContext: "guest",
      }).pipe(Effect.flip);

      expect(error).toBeInstanceOf(ImageTransferFailed);
      if (Schema.is(ImageTransferFailed)(error)) {
        expect(error.step).toBe("save");
        expect(error.context).toBe("default");
        expect(error.exitCode).toBe(1);
        expect(error.save.output).toContain("broken pipe");
        expect(error.save.terminated).toBe(false);
        expect(error.load.exitCode).toBe(1);
        expect(error.load.output).toContain("unexpected EOF");
        expect(error.message).toContain("broken pipe");
        expect(error.message).toContain("unexpected EOF");
      }
    }),
  );

  test(
    "preserves silent non-zero save exit alongside load failure",
    Effect.gen(function* () {
      const bin = yield* fakeDocker(`
if [ "$3" = "save" ]; then
  exit 42
elif [ "$3" = "load" ]; then
  cat >/dev/null
  echo "unexpected EOF" >&2
  exit 1
fi`);

      const error = yield* streamImageTransfer({
        bin,
        env: {},
        sourceContext: "default",
        sourceId: "sha256:missing",
        targetContext: "guest",
      }).pipe(Effect.flip);

      expect(error).toBeInstanceOf(ImageTransferFailed);
      if (Schema.is(ImageTransferFailed)(error)) {
        expect(error.step).toBe("save");
        expect(error.exitCode).toBe(42);
        expect(error.save.exitCode).toBe(42);
        expect(error.save.terminated).toBe(false);
        expect(error.load.exitCode).toBe(1);
        expect(error.message).toContain("exited 42");
        expect(error.message).toContain("unexpected EOF");
      }
    }),
  );

  test(
    "preserves signaled save diagnostics alongside load failure",
    Effect.gen(function* () {
      const bin = yield* fakeDocker(`
if [ "$3" = "save" ]; then
  kill -KILL $$
elif [ "$3" = "load" ]; then
  cat >/dev/null
  echo "unexpected EOF" >&2
  exit 1
fi`);

      const error = yield* streamImageTransfer({
        bin,
        env: {},
        sourceContext: "default",
        sourceId: "sha256:missing",
        targetContext: "guest",
      }).pipe(Effect.flip);

      expect(error).toBeInstanceOf(ImageTransferFailed);
      if (Schema.is(ImageTransferFailed)(error)) {
        expect(error.step).toBe("save");
        expect(error.exitCode).toBeUndefined();
        expect(error.signal).toBe("SIGKILL");
        expect(error.save.signal).toBe("SIGKILL");
        expect(error.save.terminated).toBe(false);
        expect(error.load.exitCode).toBe(1);
        expect(error.message).toContain("SIGKILL");
        expect(error.message).toContain("unexpected EOF");
      }
    }),
  );

  test(
    "preserves both process diagnostics when save and load fail independently",
    Effect.gen(function* () {
      const bin = yield* fakeDocker(`
if [ "$3" = "save" ]; then
  echo "source daemon crashed" >&2
  exit 2
elif [ "$3" = "load" ]; then
  echo "remote daemon unreachable" >&2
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
        expect(error.save.exitCode).toBe(2);
        expect(error.save.output).toContain("source daemon crashed");
        expect(error.save.terminated).toBe(false);
        expect(error.load.exitCode).toBe(1);
        expect(error.load.output).toContain("remote daemon unreachable");
        expect(error.message).toContain("source daemon crashed");
        expect(error.message).toContain("remote daemon unreachable");
      }
    }),
  );

  test(
    "preserves non-zero exit code in message when a terminated save traps SIGTERM and exits non-zero",
    Effect.gen(function* () {
      const bin = yield* fakeDocker(`
if [ "$3" = "save" ]; then
  trap 'exit 42' TERM
  sleep 5
elif [ "$3" = "load" ]; then
  echo "load refused" >&2
  exit 1
fi`);

      const error = yield* streamImageTransfer({
        bin,
        env: {},
        sourceContext: "default",
        sourceId: "sha256:abc",
        targetContext: "guest",
        forceKillAfter: "200 millis",
      }).pipe(Effect.flip);

      expect(error).toBeInstanceOf(ImageTransferFailed);
      if (Schema.is(ImageTransferFailed)(error)) {
        expect(error.step).toBe("load");
        expect(error.save.terminated).toBe(true);
        expect(error.save.exitCode).toBe(42);
        expect(error.message).toContain("exited 42");
      }
    }),
  );

  test(
    "bounds explicit termination when save ignores SIGTERM",
    Effect.gen(function* () {
      const bin = yield* fakeDocker(`
if [ "$3" = "save" ]; then
  trap '' TERM
  sleep 5
elif [ "$3" = "load" ]; then
  echo "load refused" >&2
  exit 1
fi`);

      const [elapsed, error] = yield* streamImageTransfer({
        bin,
        env: {},
        sourceContext: "default",
        sourceId: "sha256:abc",
        targetContext: "guest",
        forceKillAfter: "100 millis",
      }).pipe(Effect.flip, Effect.timed);

      expect(Duration.toMillis(elapsed)).toBeLessThan(2000);
      expect(error).toBeInstanceOf(ImageTransferFailed);
      if (Schema.is(ImageTransferFailed)(error)) {
        expect(error.step).toBe("load");
        expect(error.output).toContain("load refused");
        expect(error.save.terminated).toBe(true);
      }
    }),
  );

  test(
    "bounds termination when load fails after save closes stdout and ignores SIGTERM",
    Effect.gen(function* () {
      const bin = yield* fakeDocker(`
if [ "$3" = "save" ]; then
  trap '' TERM
  exec 1>&-
  sleep 5
elif [ "$3" = "load" ]; then
  cat >/dev/null
  echo "load rejected archive" >&2
  exit 1
fi`);

      const [elapsed, error] = yield* streamImageTransfer({
        bin,
        env: {},
        sourceContext: "default",
        sourceId: "sha256:abc",
        targetContext: "guest",
        saveExitGrace: "80 millis",
        forceKillAfter: "100 millis",
      }).pipe(Effect.flip, Effect.timed);

      expect(Duration.toMillis(elapsed)).toBeLessThan(2000);
      expect(error).toBeInstanceOf(ImageTransferFailed);
      if (Schema.is(ImageTransferFailed)(error)) {
        expect(error.step).toBe("load");
        expect(error.output).toContain("load rejected archive");
        expect(error.save.terminated).toBe(true);
      }
    }),
  );

  test(
    "bounds scoped cancellation when children ignore SIGTERM",
    Effect.gen(function* () {
      const bin = yield* fakeDocker(`
trap '' TERM
sleep 5`);

      const [elapsed, result] = yield* streamImageTransfer({
        bin,
        env: {},
        sourceContext: "default",
        sourceId: "sha256:abc",
        targetContext: "guest",
        forceKillAfter: "100 millis",
      }).pipe(Effect.timeoutOption("100 millis"), Effect.timed);

      expect(Option.isNone(result)).toBe(true);
      expect(Duration.toMillis(elapsed)).toBeLessThan(2000);
    }),
  );
});

describe("LoadedImageProvider", () => {
  test(
    "resolves DockerEnvironment per invocation for context inspect, inspect, save, load, and tag",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "iae-loaded-env-" });
      const logFile = path.join(dir, "invocations.log");
      const bin = yield* fakeDocker(`
printf '%s|%s|%s\n' "\${DOCKER_CONFIG:-}" "\${DOCKER_HOST:-}" "$*" >> "${logFile}"
if [ "$1" = "context" ] && [ "$2" = "inspect" ]; then
  if [ -n "\${DOCKER_HOST:-}" ]; then
    echo "$DOCKER_HOST"
  else
    echo "unix:///var/run/docker.sock"
  fi
elif [ "$1" = "--context" ] && [ "$3" = "image" ] && [ "$4" = "inspect" ]; then
  if [ "$2" = "default" ]; then
    echo '[{"Id":"sha256:source123"}]'
  else
    echo "Error: No such image" >&2
    exit 1
  fi
elif [ "$1" = "--context" ] && [ "$3" = "save" ]; then
  printf 'image-archive'
elif [ "$1" = "--context" ] && [ "$3" = "load" ]; then
  cat >/dev/null
  echo "Loaded image ID: sha256:loaded456"
elif [ "$1" = "--context" ] && [ "$3" = "tag" ]; then
  exit 0
else
  echo "unexpected args: $*" >&2
  exit 9
fi`);

      const providerLayer = LoadedImageProvider.pipe(
        Layer.provide(DockerLive),
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ DOCKER_BIN: bin }))),
      );
      const services = yield* Layer.build(providerLayer).pipe(
        Effect.provideService(DockerEnvironment, { DOCKER_CONFIG: "/tmp/provider-construction" }),
      );
      const provider = yield* Effect.provideContext(LoadedImage.Provider, services);
      const call = (env: Record<string, string>, id: string) =>
        provider
          .reconcile({
            id,
            fqn: id,
            instanceId: id,
            news: { image: "app:1", context: "guest" },
            olds: undefined,
            output: undefined,
            session: noopSession,
            bindings: [],
          })
          .pipe(Effect.provideService(DockerEnvironment, env));

      const first = yield* call(
        { DOCKER_CONFIG: "/tmp/config-one", DOCKER_HOST: "unix:///var/run/docker.sock" },
        "img-one",
      );
      const second = yield* call(
        { DOCKER_CONFIG: "/tmp/config-two", DOCKER_HOST: "unix:///var/run/docker.sock" },
        "img-two",
      );
      const remoteError = yield* call(
        { DOCKER_CONFIG: "/tmp/config-remote", DOCKER_HOST: "ssh://root@remote" },
        "img-remote",
      ).pipe(Effect.flip);

      expect(first.imageId).toBe("sha256:loaded456");
      expect(second.imageId).toBe("sha256:loaded456");
      expect(remoteError).toBeInstanceOf(SourceNotLocal);
      if (Schema.is(SourceNotLocal)(remoteError)) {
        expect(remoteError.host).toBe("ssh://root@remote");
      }

      const log = yield* fs.readFileString(logFile);
      const lines = Str.split(Str.trim(log), "\n");
      const has = (config: string, subcmd: string) =>
        Arr.some(lines, (line) => Str.startsWith(`${config}|`)(line) && Str.includes(subcmd)(line));

      expect(Arr.some(lines, Str.startsWith("/tmp/provider-construction|"))).toBe(false);
      for (const config of ["/tmp/config-one", "/tmp/config-two"]) {
        expect(has(config, "context inspect default")).toBe(true);
        expect(has(config, "--context default image inspect")).toBe(true);
        expect(has(config, "--context guest image inspect")).toBe(true);
        expect(has(config, "--context default save sha256:source123")).toBe(true);
        expect(has(config, "--context guest load")).toBe(true);
        expect(has(config, "--context guest tag sha256:loaded456")).toBe(true);
      }
      expect(has("/tmp/config-remote", "context inspect default")).toBe(true);
      expect(has("/tmp/config-remote", "save")).toBe(false);
      expect(has("/tmp/config-remote", "load")).toBe(false);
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
