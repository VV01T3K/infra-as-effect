// Builds the lab's base from nothing, or goes on where such a run stopped (`Lab.bootstrap`): the guests, restic and
// OpenBao with its data from the newest backup, OpenBao's SSH CAs, then DNS and the proxy, which OpenBao is reached
// through. Then everyday deploys take over (stacks/deploy.ts).
//   bun stacks/bootstrap.ts
// The state's database is one of the things it builds, so its own state is in `.alchemy` here, sealed, until its last
// step moves it there. What is there already is taken over (`--adopt`): the run needs no state from before.
// It asks for the secrets it needs (the owner's password manager has them) and, once, for a YubiKey. The switch-over
// from infra-as-script starts it with its own steps in between: migration/bootstrap.ts.
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Arr from "effect/Array";
import * as Prompt from "effect/cli/Prompt";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as PlatformError from "effect/PlatformError";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Record from "effect/Record";
import * as Str from "effect/String";
import * as Lab from "../src/Lab/index.ts";
import * as Live from "../src/Lab/Live.ts";
import { SshClient } from "../src/lib/Ssh/SshClient.ts";
import { OpenBaoClient } from "../src/providers/OpenBao/Client.ts";
import { Credentials } from "../src/providers/OpenBao/Credentials.ts";
import * as Secrets from "../src/Secrets/index.ts";
import { openbao, reach } from "./live.ts";
import { deploy, deployGuests, moveState } from "./run.ts";

/** A secret from the owner's password manager. */
const ask = (message: string) =>
  Prompt.run(
    Prompt.Hidden({
      message,
      validate: (value) =>
        Str.isEmpty(Str.trim(value)) ? Effect.fail("needed") : Effect.succeed(Str.trim(value)),
    }),
  );

/** What outlived the lab, or an earlier run of this, is in no state here. */
const takeOver = ["--adopt"];

type StepError =
  | PlatformError.PlatformError
  | Effect.Error<ReturnType<typeof deployGuests>>
  | Effect.Error<ReturnType<typeof Secrets.openFromBackup>>;

export interface LiveSteps<E> {
  /** Before the guests are deployed: the machines trust the run by now. */
  readonly beforeGuests: Effect.Effect<void, E, SshClient>;
  /** Before OpenBao's data is put back from its newest backup. */
  readonly beforeRestore: Effect.Effect<void, E, SshClient>;
  /** The command for the owner's terminal that runs `logins`: SSH as root to each machine, one after another. */
  readonly trustWith: (logins: string) => string;
}

export const bootstrapLive = <E>(steps: LiveSteps<E>) =>
  Effect.gen(function* () {
    const secrets: Lab.DeploySecrets = {
      ALCHEMY_STATE_PASSPHRASE: yield* ask("The state's passphrase"),
      RESTIC_PASSWORD: yield* ask("restic's password"),
      OPENBAO_SEAL_KEY: yield* ask("OpenBao's seal key"),
    };
    const rootToken = yield* ask("OpenBao's root token");
    const machines = Record.values(Live.machines);

    const guests = (logins: Lab.Logins) =>
      deployGuests({ ...secrets, ...logins.environment }, takeOver).pipe(
        Effect.provideService(SshClient, logins.ssh),
      );

    const lab = yield* Lab.bootstrap<
      E | StepError,
      ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
    >({
      reach,
      openbao: openbao.server,
      trust: (script) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const knownHosts = `${script}.known_hosts`;
          yield* fs.writeFileString(
            knownHosts,
            Arr.join(
              Arr.map(machines, ({ address, hostKey }) => `${address} ${hostKey}\n`),
              "",
            ),
          );
          const logins = `for m in ${Arr.join(
            Arr.map(machines, ({ address }) => address),
            " ",
          )}; do ssh -o UserKnownHostsFile=${knownHosts} root@$m sh -s < ${script}; done`;
          yield* Console.log(
            `\nThe Proxmox machines don't trust this run yet. In another terminal, with your YubiKey:\n\n  ${steps.trustWith(logins)}\n\nThe run goes on by itself.`,
          );
        }),
      guests: (logins) =>
        steps.beforeGuests.pipe(
          Effect.provideService(SshClient, logins.ssh),
          Effect.andThen(guests(logins)),
        ),
      core: (logins) => deploy("stacks/core.ts", { ...secrets, ...logins.environment }, takeOver),
      open: (logins) =>
        steps.beforeRestore.pipe(
          Effect.andThen(
            Secrets.openFromBackup({ server: openbao.server, job: openbao.job, rootToken }),
          ),
          Effect.as(rootToken),
          Effect.provideService(SshClient, logins.ssh),
        ),
      access: (logins) =>
        deploy("stacks/access.ts", { ...secrets, ...logins.environment }, takeOver),
    });
    // OpenBao's name and its address: every later deploy reads its secrets there.
    for (const file of ["stacks/dns.ts", "stacks/proxy.ts"]) {
      yield* deploy(file, { ...secrets, ...lab.environment }, takeOver);
    }
    const moved = yield* moveState(secrets.ALCHEMY_STATE_PASSPHRASE).pipe(
      Effect.provideService(SshClient, lab.ssh),
    );
    yield* Console.log(`\nThe state is in its database now: ${Arr.join(moved, ", ")}`);
    // With these in OpenBao, everyday deploys (stacks/deploy.ts) need only a login there.
    yield* Lab.saveDeploySecrets(secrets).pipe(
      Effect.provideServiceEffect(OpenBaoClient, OpenBaoClient.make),
      Effect.provideService(Credentials, Effect.succeed(lab.openbao)),
    );
  }).pipe(Effect.scoped, Effect.provide([BunServices.layer, FetchHttpClient.layer]));

if (import.meta.main) {
  BunRuntime.runMain(
    bootstrapLive({
      beforeGuests: Effect.void,
      beforeRestore: Effect.void,
      trustWith: (logins) => logins,
    }),
  );
}
