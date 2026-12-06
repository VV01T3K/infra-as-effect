// A run that brings up a dev stage, logs in to its guest, prints `READY <network> <guest>` and waits to be killed:
// what an interrupted test run leaves behind. DevGuests.test.ts runs it.
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Arr from "effect/Array";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { CertificateAuthority } from "../../src/lib/Ssh/CertificateAuthority.ts";
import { makeIdentity, SshClient } from "../../src/lib/Ssh/SshClient.ts";
import * as Dev from "./DevGuests.ts";

const program = Effect.gen(function* () {
  const ca = yield* CertificateAuthority.makeLocal;
  const stage = yield* Dev.make({ name: "hold-dev-guests", guests: 1 }).pipe(
    Effect.provideService(CertificateAuthority, ca),
  );
  const guest = yield* Effect.fromOption(Arr.get(stage.guests, 0));
  const identity = yield* makeIdentity({ principals: ["root"], validity: "10 minutes" }).pipe(
    Effect.provideService(CertificateAuthority, ca),
  );
  const ssh = yield* SshClient.make({ identity, knownHosts: stage.knownHosts, user: "root" });
  yield* ssh.run(guest.address, "true");
  yield* Console.log(`READY ${stage.network} ${guest.name}`);
  return yield* Effect.never;
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- this script is an entry point.
}).pipe(Effect.scoped, Effect.provide(BunServices.layer));

await Effect.runPromise(program);
