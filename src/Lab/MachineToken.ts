import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { SshClient } from "../lib/Ssh/SshClient.ts";

/** A token for a Proxmox machine's API. */
export interface MachineToken {
  readonly id: Redacted.Redacted;
  readonly secret: Redacted.Redacted;
}

const Made = Schema.fromJsonString(
  Schema.Struct({ "full-tokenid": Schema.String, value: Schema.String }),
);

/**
 * A token of root's for `machine`'s API, made over SSH and deleted with the scope; it ends by itself after three hours.
 * The bootstrap run's, before OpenBao can hold one.
 */
export const machineToken = Effect.fn("Lab.machineToken")(function* (machine: string) {
  const ssh = yield* SshClient;
  const now = yield* Clock.currentTimeMillis;
  const name = `bootstrap-${now}`;
  const expire = Math.ceil(now / 1000) + 3 * 60 * 60;
  const made = yield* Effect.acquireRelease(
    ssh.run(
      machine,
      `pveum user token add root@pam ${name} --privsep 0 --expire ${expire} --output-format json`,
    ),
    () => ssh.run(machine, `pveum user token remove root@pam ${name}`).pipe(Effect.orDie),
  ).pipe(Effect.flatMap(Schema.decodeEffect(Made)));
  return {
    id: Redacted.make(made["full-tokenid"]),
    secret: Redacted.make(made.value),
  } satisfies MachineToken;
});
