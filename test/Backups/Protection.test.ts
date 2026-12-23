/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// What a deploy does with nobody watching (docs/decisions.md, "Deploys run by themselves"), on this computer's Docker
// and with no removal policy, as the live stacks have none.
import { expect } from "bun:test";
import * as Docker from "@alchemy.run/docker";
import * as Test from "@alchemy.run/test/Bun";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";
import * as Str from "effect/String";
import * as Data from "../../src/Backups/Data.ts";
import type { Target } from "../../src/Target.ts";
import { docker, imageRef, whoamiImage } from "../fixtures/Docker.ts";

const { test } = Test.make({ providers: Docker.providers(), sidecar: false });

/** A service with data: its container listens on `port`. */
const service = (port: number) =>
  Effect.gen(function* () {
    const context = yield* Docker.Context("engine", { docker: "host=unix:///var/run/docker.sock" });
    const target: Target = { host: "this computer", context };
    const data = yield* Data.volume("data", { target, backup: Data.exempt("a test's") });
    const app = yield* Docker.Container("app", {
      context,
      image: imageRef(whoamiImage),
      command: ["--port", `${port}`],
      volumes: [{ hostPath: data.volume.name, containerPath: "/data" }],
      start: true,
    });
    return { app: app.name, volume: data.volume.name };
  }).pipe(Effect.orDie);

/** The IDs of the running containers with `volume` mounted. */
const running = (volume: string) =>
  docker(["ps", "--quiet", "--filter", `volume=${volume}`]).pipe(
    Effect.map((ids) => Str.split(Str.trim(ids), "\n")),
  );

test.provider(
  "a deploy replaces a container, and is refused whole when it would remove data",
  (stack) =>
    Effect.gen(function* () {
      const first = yield* stack.deploy(service(8001));
      const before = yield* running(first.volume);
      const second = yield* stack.deploy(service(8002));
      expect(second.volume).toBe(first.volume);
      const after = yield* running(first.volume);
      // The new container alone: the old one is gone, not left beside it on the same data.
      expect(after).toHaveLength(1);
      expect(after).not.toEqual(before);

      const refused: unknown = yield* Effect.flip(stack.deploy(Effect.void));
      expect(refused).toBeInstanceOf(RemovalPolicy.ProtectedResource);
      const still = yield* running(first.volume);
      expect(still).toEqual(after);
    }).pipe(
      // On purpose, it takes two deploys: one that lifts the protection, one that removes.
      Effect.ensuring(
        stack
          .deploy(service(8002).pipe(RemovalPolicy.destroy()))
          .pipe(Effect.andThen(stack.destroy()), Effect.orDie),
      ),
    ),
  { timeout: 60_000 },
);
