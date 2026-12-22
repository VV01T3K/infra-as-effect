// The switch-over's bootstrap run (migration/README.md): `stacks/bootstrap.ts` with infra-as-script's old guests out of
// the way and its last OpenBao backup as the one to restore.
//   bun migration/bootstrap.ts
import * as os from "node:os";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as Record from "effect/Record";
import * as Live from "../src/Lab/Live.ts";
import { quote } from "../src/lib/Ssh/SshClient.ts";
import { bootstrapLive } from "../stacks/bootstrap.ts";
import { guests, openbao } from "../stacks/live.ts";
import { importOpenBao, oldGuestsStopped } from "./SwitchOver.ts";

BunRuntime.runMain(
  bootstrapLive({
    beforeGuests: oldGuestsStopped(Record.keys(Live.machines), guests),
    beforeRestore: importOpenBao({
      machine: "kestrel",
      vmid: guests.zoltan.vmid,
      job: openbao.job,
    }),
    // The old fleet key, unlocked once with the YubiKey, for both machines.
    trustWith: (logins) =>
      `cd ${os.homedir()}/Projects/infra-as-script && ops/scripts/with-fleet-key.sh sh -c ${quote(logins)}`,
  }),
);
