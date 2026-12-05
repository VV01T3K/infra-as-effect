import { expect } from "bun:test";
import * as Docker from "@alchemy.run/docker";
import * as Test from "@alchemy.run/test/Bun";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import Stack from "../alchemy.run.ts";

const { test, beforeAll, afterAll, deploy, destroy } = Test.make({
  providers: Docker.providers(),
  state: Alchemy.localState(),
});

const stack = beforeAll(deploy(Stack));

afterAll(destroy(Stack));

test(
  "the smoke stack creates its network on this machine's Docker",
  Effect.gen(function* () {
    const { network } = yield* stack;
    expect(network).toBeString();
    const found = Bun.spawnSync(["docker", "network", "inspect", network]);
    expect(found.exitCode).toBe(0);
  }),
  { timeout: 60_000 },
);
