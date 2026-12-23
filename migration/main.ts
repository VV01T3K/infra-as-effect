// The switch-over's one-time steps (migration/README.md), each run by the owner.
//   bun migration/main.ts secrets   (with BAO_ADDR and BAO_TOKEN)
//   bun migration/main.ts dns   (with both, and an SSH tunnel)
//   bun migration/main.ts backup-import <job> <directory on the job's machine>   (prints what to run there)
//   bun migration/main.ts forgejo-dump <infra-as-script's forgejo.tar> <directory for the new forgejo.tar>
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import { readSecret } from "../src/Lab/Secret.ts";
import { OpenBaoClient } from "../src/providers/OpenBao/Client.ts";
import { Credentials } from "../src/providers/OpenBao/Credentials.ts";
import { Credentials as DnsCredentials } from "../src/providers/Technitium/Credentials.ts";
import { importCommand } from "./BackupImport.ts";
import { compareDns, newDns } from "./Dns.ts";
import { convertForgejoDump } from "./ForgejoDump.ts";
import { copySecrets, MigrationError } from "./Secrets.ts";

/** The owner's OpenBao login, from the environment as infra-as-script's scripts take it. */
const credentials = Layer.effect(
  Credentials,
  Config.all({ address: Config.String("BAO_ADDR"), token: Config.Redacted("BAO_TOKEN") }).pipe(
    Effect.map((connection) => Effect.succeed(connection)),
  ),
);

const [step = "", ...args] = process.argv.slice(2);

/** The old OpenBao, with the owner's login. Only the steps that need it read BAO_ADDR and BAO_TOKEN. */
const openBao = OpenBaoClient.layer.pipe(Layer.provide([credentials, FetchHttpClient.layer]));

/** This end of the SSH tunnel to the old DNS server's web service. */
const oldDns = "http://127.0.0.1:5380";

const list = (lines: ReadonlyArray<string>) =>
  Arr.isReadonlyArrayEmpty(lines) ? "  nothing" : `  ${Arr.join(lines, "\n  ")}`;

const dns = Effect.gen(function* () {
  const secret = yield* readSecret("services/technitium", ["technitium_admin_password"]);
  const wanted = yield* newDns;
  const { expected, unexpected } = yield* compareDns(oldDns, wanted).pipe(
    Effect.provideService(
      DnsCredentials,
      Effect.succeed({ username: "admin", password: secret("technitium_admin_password") }),
    ),
  );
  return yield* Console.log(
    `Goes with the old lab, as planned:\n${list(expected)}\n\nThe new DNS doesn't have, decide on each:\n${list(unexpected)}`,
  );
}).pipe(Effect.provide([openBao, FetchHttpClient.layer]));

const secrets = Effect.gen(function* () {
  const changed = yield* copySecrets("kv");
  return yield* Console.log(
    changed.length === 0
      ? "every secret was there already"
      : `copied into kv: ${Arr.join(changed, ", ")}`,
  );
}).pipe(
  // An entry point too: only this step needs OpenBao (and BAO_ADDR, BAO_TOKEN).
  // oxlint-disable-next-line effecttsgo/strict-effect-provide
  Effect.provide(openBao),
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
  if (step === "secrets") return yield* secrets;
  if (step === "dns") return yield* dns;
  if (step === "forgejo-dump") return yield* forgejoDump;
  if (step === "backup-import") return yield* backupImport;
  return yield* MigrationError.make({
    message: `no step "${step}": secrets, dns, forgejo-dump, backup-import`,
  });
}).pipe(
  // The entry point.
  // oxlint-disable-next-line effecttsgo/strict-effect-provide
  Effect.provide(BunServices.layer),
);

await Effect.runPromise(program);
