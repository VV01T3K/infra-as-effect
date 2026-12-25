// What a run records of the containers (scripts/verify/Evidence.ts).
import { expect } from "bun:test";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Str from "effect/String";
import * as Evidence from "../../scripts/verify/Evidence.ts";
import * as Process from "../../src/lib/Process.ts";
import { eventually } from "../fixtures/Docker.ts";
import * as Test from "../fixtures/Harness.ts";
import { worktree } from "../fixtures/Stack.ts";

const { test } = Test.make({ providers: Layer.empty });

const alpine =
  "docker.io/library/alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf";

test(
  "a container's log and its failed end outlive it, and one that was told to stop is no failure",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "iae-evidence-" });
    const from = yield* Clock.currentTimeMillis;
    const { between, logs } = yield* Evidence.record(directory);
    const name = `iae-evidence-${yield* worktree}`;
    const container = (as: string, script: string) =>
      Effect.acquireRelease(
        Process.run("docker", [
          "run",
          "--detach",
          "--network=none",
          `--name=${name}-${as}`,
          alpine,
          "sh",
          "-c",
          script,
        ]),
        () =>
          Process.run("docker", ["rm", "--force", "--volumes", `${name}-${as}`]).pipe(Effect.orDie),
      );
    const log = `${logs}/${name}-fails.log`;
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* container("stops", "sleep 60");
        yield* container("fails", "echo going down; until [ -e /go ]; do sleep 0.1; done; exit 3");
        yield* eventually(
          Effect.filterOrFail(fs.readFileString(log), Str.includes("going down"), () => "no log"),
        );
        yield* Process.run("docker", ["exec", `${name}-fails`, "touch", "/go"]);
        yield* Process.run("docker", ["wait", `${name}-fails`]);
      }),
    );
    const kept = yield* fs.readFileString(log);
    expect(kept).toContain("going down");
    const to = yield* Clock.currentTimeMillis;
    const ours = between(from, to).pipe(
      Effect.map(({ containers, computer }) => ({
        containers: Arr.filter(containers, Str.startsWith(name)),
        computer,
      })),
    );
    const { containers, computer } = yield* eventually(
      Effect.filterOrFail(
        ours,
        (found) => found.containers.length > 0,
        () => "no end",
      ),
    );
    expect(containers).toEqual([`${name}-fails exited with 3`]);
    expect(computer).toMatch(/^load up to \d+, at least \d+ GB free/);
  }).pipe(Effect.scoped),
);
