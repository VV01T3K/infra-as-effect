// What the live stacks share.
//
// Environment, for the logins: BAO_ADDR and BAO_TOKEN, OpenBao with a deploy token, whose CAs sign them; or, while there
// is no OpenBao, SSH_CA_DIRECTORY, a directory with a CA of this computer's own (made there if empty: enough for a
// plan that logs in nowhere). For the state: STATE_BUCKET_* and ALCHEMY_STATE_PASSPHRASE, or `.alchemy` here.
import { fileURLToPath } from "node:url";
import { DockerEnvironment } from "@alchemy.run/docker/Docker";
import * as Arr from "effect/Array";
import * as Layer from "effect/Layer";
import * as Record from "effect/Record";
import * as Live from "../src/Lab/Live.ts";
import { logins, type Reach } from "../src/Lab/Logins.ts";

export { state } from "../src/Platform/Contract.ts";

/** Every guest of the lab, on either machine. */
export const guests = { ...Live.guests.torus, ...Live.guests.kestrel };

/** The names and addresses guests answer SSH at, and their host certificates name. */
export const guestNames = Arr.flatMap(Record.toEntries(guests), ([name, guest]) => [
  guest.address,
  name,
]);

/** The machines and guests over SSH. */
export const reach: Reach = { machines: Live.machines, guests: guestNames };

export const liveLogins = logins(reach);

/** The Docker CLI's settings, apart from the owner's: the contexts the stacks make are in them. */
export const dockerConfig = Layer.succeed(DockerEnvironment, {
  DOCKER_CONFIG: fileURLToPath(new URL("../.alchemy/docker", import.meta.url)),
});

/** OpenBao's container on zoltan, and its backup's job. */
export const openbao = {
  server: { host: guests.zoltan.address, name: "openbao" },
  job: { name: "openbao-data", host: guests.zoltan.address, directory: "/etc/infra-backup" },
  /** Its directory on zoltan, `Secrets.OpenBaoServer`'s default. */
  directory: "/opt/openbao",
} as const;
