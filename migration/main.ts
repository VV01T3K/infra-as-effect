// The switch-over's one-time steps (migration/README.md), each run by the owner.
//   BAO_ADDR=https://… BAO_TOKEN=… bun migration/main.ts forgejo-secrets [kv/services/forgejo]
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
import { copyForgejoSecrets, MigrationError } from "./ForgejoSecrets.ts";

/** The owner's OpenBao login, from the environment as infra-as-script's scripts take it. */
const credentials = Layer.effect(
  Credentials,
  Config.all({ address: Config.String("BAO_ADDR"), token: Config.Redacted("BAO_TOKEN") }).pipe(
    Effect.map((connection) => Effect.succeed(connection)),
  ),
);

const [step = "", secret = "kv/services/forgejo"] = process.argv.slice(2);

const program = Effect.gen(function* () {
  if (step !== "forgejo-secrets") {
    return yield* MigrationError.make({ message: `no step "${step}": forgejo-secrets` });
  }
  const [mount, ...path] = Str.split(secret, "/");
  yield* copyForgejoSecrets({ mount, path: Arr.join(path, "/") });
  return yield* Console.log(`Forgejo's secrets copied in ${secret}`);
}).pipe(
  // The entry point.
  // oxlint-disable-next-line effecttsgo/strict-effect-provide
  Effect.provide(
    OpenBaoClient.layer.pipe(
      Layer.provide([credentials, FetchHttpClient.layer]),
      Layer.provideMerge(BunServices.layer),
    ),
  ),
);

await Effect.runPromise(program);
