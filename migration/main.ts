// The switch-over's one-time steps (migration/README.md), each run by the owner.
//   BAO_ADDR=https://… BAO_TOKEN=… bun migration/main.ts forgejo-secrets [kv/services/forgejo]
//   bun migration/main.ts backup-import <job> <directory on the job's machine>   (prints what to run there)
//   bun migration/main.ts forgejo-dump <infra-as-script's forgejo.tar> <directory for the new forgejo.tar>
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Str from "effect/String";
import { OpenBaoClient } from "../src/providers/OpenBao/Client.ts";
import { Credentials } from "../src/providers/OpenBao/Credentials.ts";
import { importCommand } from "./BackupImport.ts";
import { convertForgejoDump } from "./ForgejoDump.ts";
import { copyForgejoSecrets, MigrationError } from "./ForgejoSecrets.ts";

/** The owner's OpenBao login, from the environment as infra-as-script's scripts take it. */
const credentials = Layer.effect(
  Credentials,
  Config.all({ address: Config.String("BAO_ADDR"), token: Config.Redacted("BAO_TOKEN") }).pipe(
    Effect.map((connection) => Effect.succeed(connection)),
  ),
);

const [step = "", ...args] = process.argv.slice(2);

const forgejoSecrets = Effect.gen(function* () {
  const [secret = "kv/services/forgejo"] = args;
  const [mount, ...path] = Str.split(secret, "/");
  yield* copyForgejoSecrets({ mount, path: Arr.join(path, "/") });
  return yield* Console.log(`Forgejo's secrets copied in ${secret}`);
}).pipe(
  // An entry point too: only this step needs OpenBao (and BAO_ADDR, BAO_TOKEN).
  // oxlint-disable-next-line effecttsgo/strict-effect-provide
  Effect.provide(OpenBaoClient.layer.pipe(Layer.provide([credentials, FetchHttpClient.layer]))),
);

const forgejoDump = Effect.gen(function* () {
  const [dump, into] = args;
  if (dump === undefined || into === undefined) {
    return yield* MigrationError.make({ message: "forgejo-dump <old forgejo.tar> <directory>" });
  }
  yield* convertForgejoDump({ dump, into });
  return yield* Console.log(`The new Forgejo's backup is in ${into}/forgejo.tar`);
});

const backupImport = Effect.gen(function* () {
  const [job, from] = args;
  if (job === undefined || from === undefined) {
    return yield* MigrationError.make({
      message: "backup-import <job> <directory on its machine>",
    });
  }
  const command = yield* importCommand({ job, from });
  return yield* Console.log(command);
});

const program = Effect.gen(function* () {
  if (step === "forgejo-secrets") return yield* forgejoSecrets;
  if (step === "forgejo-dump") return yield* forgejoDump;
  if (step === "backup-import") return yield* backupImport;
  return yield* MigrationError.make({
    message: `no step "${step}": forgejo-secrets, forgejo-dump, backup-import`,
  });
}).pipe(
  // The entry point.
  // oxlint-disable-next-line effecttsgo/strict-effect-provide
  Effect.provide(BunServices.layer),
);

await Effect.runPromise(program);
