// Alchemy's Docker provider, patched (patches/@alchemy.run%2Fdocker@*.patch), reads a container's reserved address
// while it restarts: a container in a crash loop no longer blocks the deploy that would fix it.
import { expect } from "bun:test";
import * as Docker from "@alchemy.run/docker";
import * as Test from "@alchemy.run/test/Bun";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Str from "effect/String";
import { alpineImage, docker, eventually, imageRef } from "../../fixtures/Docker.ts";
import * as FixtureStack from "../../fixtures/Stack.ts";

const { test } = Test.make({ providers: Layer.empty });

/** The fifth address of a `/27` such as `172.16.8.32/27`. */
const fifth = (subnet: string) => {
  const [base] = Str.split(subnet, "/");
  const [a, b, c, d] = Str.split(base, ".");
  return `${a}.${b}.${c}.${Number(d) + 5}`;
};

test(
  "a deploy goes through while a container with a fixed address restarts in a loop",
  Effect.gen(function* () {
    const name = `iae-restarting-${yield* FixtureStack.worktree}`;
    const stack = yield* FixtureStack.make("restarting", Docker.providers());
    const resources = (subnet: string) =>
      Effect.gen(function* () {
        const network = yield* Docker.Network("network", {
          name,
          internal: true,
          ipam: { config: [{ subnet }] },
        });
        return yield* Docker.Container("crashing", {
          name,
          image: imageRef(alpineImage),
          command: ["sh", "-c", "exit 1"],
          restart: "always",
          networks: [{ name: network.name, ipv4Address: fifth(subnet) }],
          dnsSearch: ["."],
          start: true,
        });
      });
    yield* stack.deployOnSubnet(resources);
    yield* eventually(
      docker(["inspect", "--format", "{{.State.Status}}", name]).pipe(
        Effect.filterOrFail((status) => status === "restarting"),
      ),
      { every: "100 millis", within: "30 seconds" },
    );
    // Unchanged: the deploy reads the container while Docker restarts it, and leaves it as it is.
    const id = yield* docker(["inspect", "--format", "{{.Id}}", name]);
    yield* stack.deployOnSubnet(resources);
    const after = yield* docker(["inspect", "--format", "{{.Id}}", name]);
    expect(after).toBe(id);
  }).pipe(Effect.scoped),
  { timeout: 120_000 },
);
