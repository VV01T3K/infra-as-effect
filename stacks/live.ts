// What the live stacks share.
//
// Environment, for the logins: BAO_ADDR and BAO_TOKEN, OpenBao with a deploy token, whose CAs sign them; or, while there
// is no OpenBao, SSH_CA_DIRECTORY, a directory with a CA of this computer's own (made there if empty: enough for a
// plan that logs in nowhere). For the state: STATE_DATABASE_URL and ALCHEMY_STATE_PASSPHRASE, or `.alchemy` here
// (`state`).
import { fileURLToPath } from "node:url";
import { DockerEnvironment } from "@alchemy.run/docker/Docker";
import { ProcessEnv } from "alchemy/Secrets";
import { Stage } from "alchemy/Stage";
import { State } from "alchemy/State";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { AccessOutput } from "../src/Lab/Access.ts";
import { CoreOutput } from "../src/Lab/Core.ts";
import * as Live from "../src/Lab/Live.ts";
import { logins, openBao, type Reach } from "../src/Lab/Logins.ts";
import { secretConfig } from "../src/Lab/Secret.ts";
import { state } from "../src/Platform/Contract.ts";
import { OpenBaoClient } from "../src/providers/OpenBao/Client.ts";
import { providers } from "../src/providers/OpenBao/Providers.ts";

export { state };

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

/** OpenBao, for what a stack makes in it and what it reads from it. */
export const openBaoProviders = providers().pipe(Layer.provide([openBao, FetchHttpClient.layer]));
export const openBaoClient = OpenBaoClient.layer.pipe(
  Layer.provide([openBao, FetchHttpClient.layer]),
);

/**
 * A stack's `secrets`: its environment, and the values of `keys` in OpenBao's secret `path`, each read in the stack with
 * `Config.Redacted("<key>")`.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- as `readSecret`.
export const secrets = (path: string, keys: ReadonlyArray<string>) => [
  // First, for the login to OpenBao; a variable that has a secret's name doesn't replace it.
  ProcessEnv(),
  secretConfig(path, keys).pipe(Layer.provide(openBaoClient)),
];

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

/** The guest the state's database is on, beside OpenBao. */
export const stateHost = guests.zoltan.address;

/** A stack this one builds on isn't there, or an older one that returned something else. */
class StackNotDeployed extends Schema.TaggedError<
  StackNotDeployed,
  { readonly brand: unique symbol }
>()("StackNotDeployed", { stack: Schema.String, cause: Schema.optional(Schema.Defect()) }) {
  override get message() {
    return `deploy stacks/${this.stack}.ts first: this stack takes what it returned`;
  }
}

/**
 * What the stack `name` returned at this stage, as its last deploy stored it. Plain values, known in the plan: a change
 * in that stack reaches this one at its next deploy.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- a name and its schema, neither piped.
export const outputOf = <S extends Schema.Decoder<unknown>>(name: string, schema: S) =>
  Effect.gen(function* () {
    const stage = yield* Stage;
    const store = yield* Effect.flatten(State);
    const stored = yield* store.getOutput({ stack: name, stage });
    return yield* Schema.decodeUnknownEffect(schema)(stored).pipe(
      Effect.mapError((cause) => StackNotDeployed.make({ stack: name, cause })),
    );
  });

/** What every service's stack takes: the backups (`stacks/core.ts`), and OpenBao's engines (`stacks/access.ts`). */
export const base = Effect.gen(function* () {
  return {
    core: yield* outputOf("core", CoreOutput),
    access: yield* outputOf("access", AccessOutput),
  };
  // Alchemy gives a stack its state store, but not in the types.
  // oxlint-disable-next-line effecttsgo/strict-effect-provide
}).pipe(Effect.provide(state));
