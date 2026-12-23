// An everyday deploy of the lab: every stack in order, or the ones named. It needs only a login to OpenBao, which has
// or signs everything else, and no YubiKey.
//   bun stacks/deploy.ts [stack...]
//
// Environment: BAO_TOKEN, or a CI job's own token (`Lab.deployLogin`). The router has a login of its own
// (stacks/router.ts), so it is deployed only by name.
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Arr from "effect/Array";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { SshClient } from "../src/lib/Ssh/SshClient.ts";
import { deploy, open, order } from "./run.ts";

const names = [...order, "router"] as const;

const run = Effect.fnUntraced(function* (
  named: ReadonlyArray<(typeof names)[number]>,
  adopt: boolean,
) {
  const { environment, ssh } = yield* open;
  const stacks =
    named.length === 0 ? order : Arr.filter(names, (stack) => Arr.contains(named, stack));
  yield* Effect.forEach(stacks, (stack) => deploy(stack, environment, adopt ? ["--adopt"] : []), {
    concurrency: 1,
    discard: true,
  }).pipe(Effect.provideService(SshClient, ssh));
}, Effect.scoped);

const command = Command.make(
  "deploy",
  {
    stacks: Argument.Literals("stack", names).pipe(
      Argument.withDescription("Only these stacks; without any, all of them but the router"),
      Argument.variadic(),
    ),
    adopt: Flag.Boolean("adopt").pipe(
      Flag.withDescription("Take over what is there but not in the state: after a rebuild"),
      Flag.withDefault(false),
    ),
  },
  ({ stacks, adopt }) => run(stacks, adopt),
).pipe(Command.withDescription("Deploys the lab's stacks, in the order they build on each other"));

if (import.meta.main) {
  BunRuntime.runMain(
    Command.run(command, { version: "0" }).pipe(
      Effect.provide([BunServices.layer, FetchHttpClient.layer]),
    ),
  );
}
