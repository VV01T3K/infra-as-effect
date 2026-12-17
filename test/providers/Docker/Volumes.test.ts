/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// Alchemy's Docker provider, patched (patches/@alchemy.run%2Fdocker@*.patch), removes a container's anonymous volumes
// with it: an image's `VOLUME` no longer outlives each delete or replace.
import { expect } from "bun:test";
import * as Docker from "@alchemy.run/docker";
import * as Test from "@alchemy.run/test/Bun";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Process from "../../../src/lib/Process.ts";
import { docker } from "../../fixtures/Docker.ts";

const { test } = Test.make({ providers: Docker.providers() });

/** The dev guests' base image, so usually here already. */
const alpine =
  "alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf";

/** An image declaring a `VOLUME`, its own per run (identical builds share an id); removed with the scope. */
const withVolume = Effect.acquireRelease(
  docker(["build", "--quiet", "-"], {
    stdin: `FROM ${alpine}\nLABEL infra-as-effect.test=volumes-${SecureRandom.uuidV4Unsafe()}\nVOLUME /data\n`,
  }),
  (id) => docker(["image", "rm", id]).pipe(Effect.orDie),
);

test.provider(
  "destroying a container removes its anonymous volumes",
  (stack) =>
    Effect.gen(function* () {
      const image = yield* withVolume;
      yield* stack.destroy();
      const container = yield* stack.deploy(
        Docker.Container("container", {
          image,
          command: ["sleep", "infinity"],
          init: true,
          dnsSearch: ["."],
          start: true,
        }),
      );
      const volume = yield* docker([
        "container",
        "inspect",
        "--format",
        '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}',
        container.id,
      ]);
      expect(volume).not.toBe("");
      // Should the provider leave it, the test still does not: removed by its exact name once the container is gone.
      yield* Effect.addFinalizer(() =>
        Process.exec("docker", ["volume", "rm", volume]).pipe(Effect.ignore),
      );
      yield* stack.destroy();
      const left = yield* docker(["volume", "ls", "--quiet", "--filter", `name=^${volume}$`]);
      expect(left).toBe("");
    }).pipe(
      // Also when an expectation fails: no container left running.
      Effect.ensuring(Effect.orDie(stack.destroy())),
      Effect.scoped,
    ),
  { timeout: 120_000 },
);
