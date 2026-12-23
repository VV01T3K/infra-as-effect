// How the live stacks are run: deployed by the bootstrap run (stacks/bootstrap.ts) and every day (stacks/deploy.ts),
// checked every night (stacks/drift.ts).
import { fileURLToPath } from "node:url";
import * as Arr from "effect/Array";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Record from "effect/Record";
import type * as Redacted from "effect/Redacted";
import * as Lab from "../src/Lab/index.ts";
import * as Live from "../src/Lab/Live.ts";
import { machineToken } from "../src/Lab/MachineToken.ts";
import * as Process from "../src/lib/Process.ts";
import { CertificateAuthority } from "../src/lib/Ssh/CertificateAuthority.ts";
import { SshClient } from "../src/lib/Ssh/SshClient.ts";
import { OpenBaoClient } from "../src/providers/OpenBao/Client.ts";
import { Credentials } from "../src/providers/OpenBao/Credentials.ts";
import * as State from "../src/State/index.ts";
import { reach, stateHost } from "./live.ts";

const checkout = fileURLToPath(new URL("..", import.meta.url));

/** The stage the lab is. */
const stage = "live";

/** Each has a stack of its own, its guests. */
const machines = Record.keys(Live.machines);

/** What a stack takes from its environment. */
export type Environment = Readonly<Record<string, string | Redacted.Redacted>>;

/** Every stack an everyday run covers, each after the ones it builds on. The router has a login of its own. */
export const order = [
  "torus",
  "kestrel",
  "core",
  "access",
  "dns",
  "proxy",
  "forgejo",
  "runner",
  "platform",
  "alerts",
  "samba",
  "tailscale",
  "pdm",
] as const;

/**
 * What an everyday run needs, all of it from its login to OpenBao (`Lab.deployLogin`): the stacks' environment, and SSH
 * to the lab. The state's connection stays open for the scope.
 */
export const open = Effect.gen(function* () {
  const connection = yield* Lab.deployLogin(Live.openBaoAddress);
  const openBao = OpenBaoClient.make.pipe(
    Effect.provideService(Credentials, Effect.succeed(connection)),
  );
  const secrets = yield* Lab.readDeploySecrets.pipe(
    Effect.provideServiceEffect(OpenBaoClient, openBao),
  );
  const ca = yield* CertificateAuthority.makeOpenBao(Lab.signers).pipe(
    Effect.provideServiceEffect(OpenBaoClient, openBao),
  );
  const ssh = yield* Lab.connect(reach, ca);
  const environment: Environment = {
    ...secrets,
    STATE_DATABASE_URL: yield* State.connection(stateHost).pipe(
      Effect.provideService(SshClient, ssh),
    ),
    BAO_ADDR: connection.address,
    BAO_TOKEN: connection.token,
  };
  return { environment, ssh };
});

/**
 * Runs `alchemy <args>` on the live stack `stack`, with its output here; its exit code. A machine's stack gets a token
 * for its API, made over SSH for this run only.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- a command and what it runs on, neither piped.
export const alchemy = (args: ReadonlyArray<string>, stack: string, environment: Environment) =>
  Effect.gen(function* () {
    yield* Console.log(`\n== ${stack}`);
    const machine = Arr.findFirst(machines, (name) => name === stack);
    const token = Option.isSome(machine) ? yield* machineToken(machine.value) : undefined;
    const child = yield* ChildProcess.make(
      "bun",
      ["--bun", "node_modules/.bin/alchemy", ...args, "--stage", stage, `stacks/${stack}.ts`],
      {
        cwd: checkout,
        env: {
          ...environment,
          ...(token === undefined
            ? {}
            : { PROXMOX_TOKEN_ID: token.id, PROXMOX_TOKEN_SECRET: token.secret }),
        },
        extendEnv: true,
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
      },
    );
    return yield* child.exitCode.pipe(Effect.map(Number));
  }).pipe(Effect.scoped);

/** Deploys the live stack `stack`. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- as `alchemy`.
export const deploy = (
  stack: string,
  environment: Environment,
  flags: ReadonlyArray<string> = [],
) =>
  alchemy(["deploy", "--yes", ...flags], stack, environment).pipe(
    Effect.filterOrFail(
      (exitCode) => exitCode === 0,
      (exitCode) =>
        Process.CommandError.make({
          command: `alchemy deploy stacks/${stack}.ts`,
          exitCode,
          stderr: "see above",
        }),
    ),
    Effect.asVoid,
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
