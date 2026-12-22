// restic and OpenBao, which come up before anything reads a secret (`Core`): after the guests.
//
// Environment: RESTIC_PASSWORD and OPENBAO_SEAL_KEY, from the owner's password manager, and a CA for the logins
// (stacks/live.ts).
import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import { KeyPairProvider } from "alchemy/KeyPair";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Backups from "../src/Backups/Providers.ts";
import { Core } from "../src/Lab/Core.ts";
import * as Live from "../src/Lab/Live.ts";
import * as DockerSsh from "../src/providers/Docker/index.ts";
import * as Host from "../src/providers/Host/index.ts";
import { dockerConfig, guests, liveLogins, state } from "./live.ts";

export default Alchemy.Stack(
  "core",
  {
    providers: Layer.mergeAll(
      Host.providers(),
      DockerSsh.providers(),
      Backups.providers(),
      KeyPairProvider(),
    ).pipe(Layer.provide([liveLogins, dockerConfig]), Layer.orDie),
    state,
  },
  Effect.gen(function* () {
    return yield* Core({
      storage: {
        host: "torus",
        address: Live.machines.torus.address,
        hostKey: Live.machines.torus.hostKey,
      },
      writers: {
        zoltan: guests.zoltan.address,
        engi: guests.engi.address,
        mantis: guests.mantis.address,
      },
      openbao: { on: "zoltan", apiAddress: Live.openBaoAddress },
      resticPassword: yield* Config.Redacted("RESTIC_PASSWORD"),
      sealKey: yield* Config.Redacted("OPENBAO_SEAL_KEY"),
    });
    // The repository on `tank` outlives every stack: a rebuild takes it over.
  }).pipe(adopt(true), Effect.orDie),
);
