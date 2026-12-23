// How the live stacks are deployed, by the bootstrap run (stacks/bootstrap.ts) and every day (stacks/deploy.ts).
import { fileURLToPath } from "node:url";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Record from "effect/Record";
import type * as Redacted from "effect/Redacted";
import * as Live from "../src/Lab/Live.ts";
import { machineToken } from "../src/Lab/MachineToken.ts";
import * as Process from "../src/lib/Process.ts";
import * as State from "../src/State/index.ts";
import { stateHost } from "./live.ts";

const checkout = fileURLToPath(new URL("..", import.meta.url));

/** The stage the lab is. */
const stage = "live";

/** What a stack takes from its environment. */
export type Environment = Readonly<Record<string, string | Redacted.Redacted>>;

/** Runs `alchemy deploy` on the stack in `file`, with its output here. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- a file and its environment, neither piped.
export const deploy = (file: string, environment: Environment, flags: ReadonlyArray<string> = []) =>
  Effect.gen(function* () {
    yield* Console.log(`\n== ${file}`);
    const child = yield* ChildProcess.make(
      "bun",
      ["--bun", "node_modules/.bin/alchemy", "deploy", "--yes", "--stage", stage, ...flags, file],
      {
        cwd: checkout,
        env: environment,
        extendEnv: true,
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
      },
    );
    yield* child.exitCode.pipe(
      Effect.filterOrFail(
        (exitCode) => exitCode === 0,
        (exitCode) =>
          Process.CommandError.make({
            command: `alchemy deploy ${file}`,
            exitCode,
            stderr: "see above",
          }),
      ),
    );
  }).pipe(Effect.scoped);

/** Deploys the guests of one Proxmox machine, with a token for its API made over SSH for this deploy only. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- as `deploy`.
export const deployMachine = (
  machine: Live.Machine,
  environment: Environment,
  flags: ReadonlyArray<string> = [],
) =>
  Effect.gen(function* () {
    const token = yield* machineToken(machine);
    yield* deploy(
      `stacks/${machine}.ts`,
      { ...environment, PROXMOX_TOKEN_ID: token.id, PROXMOX_TOKEN_SECRET: token.secret },
      flags,
    );
  }).pipe(Effect.scoped);

/** Deploys every machine's guests. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- as `deploy`.
export const deployGuests = (environment: Environment, flags: ReadonlyArray<string> = []) =>
  Effect.forEach(
    Record.keys(Live.machines),
    (machine) => deployMachine(machine, environment, flags),
    { concurrency: 1, discard: true },
  );

/** Moves the lab's state from `.alchemy` here, where the bootstrap run's deploys keep it, to its database. */
export const moveState = (passphrase: Redacted.Redacted) =>
  Effect.gen(function* () {
    const url = yield* State.connection(stateHost);
    return yield* State.moveFromLocal({
      dotAlchemy: `${checkout}/.alchemy`,
      url,
      passphrase,
      stage,
    });
  }).pipe(Effect.scoped);
