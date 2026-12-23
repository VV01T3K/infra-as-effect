// The nightly check that the lab is as the code has it: a deploy of every stack with nobody to approve it, which Alchemy
// refuses when it would change anything. It goes on after a stack that differs, and fails at the end naming each.
// `bun stacks/deploy.ts` puts back what differs from the code; `--repair` also what only the state shows.
//   bun stacks/drift.ts [--repair]
//
// Environment: as stacks/deploy.ts. The router has a login of its own, so it isn't checked.
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Arr from "effect/Array";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Schema from "effect/Schema";
import { SshClient } from "../src/lib/Ssh/SshClient.ts";
import { alchemy, open, order } from "./run.ts";

/**
 * `alchemy`'s arguments for the check. First the state against the lab (`--detect-drift`), then the code against both:
 * each sees changes by hand the other misses (docs/decisions.md). Without `--yes` and a terminal, it only reports.
 */
export const checkArgs = ["deploy", "--detect-drift"];

/** Stacks that aren't as the code has them, or couldn't be checked. */
export class LabDrifted extends Schema.TaggedError<LabDrifted, { readonly brand: unique symbol }>()(
  "LabDrifted",
  { stacks: Schema.Array(Schema.String) },
) {
  override get message() {
    return `not as the code has them, or not checked (details above): ${Arr.join(this.stacks, ", ")}`;
  }
}

/** Checks every stack with `check`, which gives `alchemy`'s exit code. */
export const checkAll = <E, R>(check: (stack: string) => Effect.Effect<number, E, R>) =>
  Effect.gen(function* () {
    const found = yield* Effect.forEach(
      order,
      (stack) => check(stack).pipe(Effect.map((exitCode) => ({ stack, exitCode }))),
      { concurrency: 1 },
    );
    const differ = Arr.filter(found, ({ exitCode }) => exitCode !== 0);
    yield* Arr.isArrayNonEmpty(differ)
      ? Effect.fail(LabDrifted.make({ stacks: Arr.map(differ, ({ stack }) => stack) }))
      : Console.log("\nthe lab is as the code has it");
  });

const run = Effect.fnUntraced(function* (repair: boolean) {
  const { environment, ssh } = yield* open;
  const args = [...checkArgs, ...(repair ? ["--yes"] : [])];
  yield* checkAll((stack) => alchemy(args, stack, environment)).pipe(
    Effect.provideService(SshClient, ssh),
  );
}, Effect.scoped);

const command = Command.make(
  "drift",
  {
    repair: Flag.Boolean("repair").pipe(
      Flag.withDescription("Put back what differs, and deploy the code"),
      Flag.withDefault(false),
    ),
  },
  ({ repair }) => run(repair),
).pipe(Command.withDescription("Checks that the lab is as the code has it"));

if (import.meta.main) {
  BunRuntime.runMain(
    Command.run(command, { version: "0" }).pipe(
      Effect.provide([BunServices.layer, FetchHttpClient.layer]),
    ),
  );
}
