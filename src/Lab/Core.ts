import * as Output from "alchemy/Output";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { scriptPath as discordAlert } from "../Alerts/Discord.ts";
import * as Data from "../Backups/Data.ts";
import * as Restic from "../Backups/Restic.ts";
import * as Guests from "../Guests/index.ts";
import * as Secrets from "../Secrets/index.ts";
import { StateDatabase } from "../State/Database.ts";
import type { Target } from "../Target.ts";
import { MachineFirewallRule } from "./MachineFirewall.ts";

export interface CoreProps<Writer extends string> {
  /** The machine with `tank`, which holds the backups: its SSH name, address and host key. */
  readonly storage: { readonly host: string; readonly address: string; readonly hostKey: string };
  /** The Docker guests with data, each by its address, which is also its SSH destination: each gets a restic client. */
  readonly writers: Readonly<Record<Writer, string>>;
  /** The guest OpenBao runs on, its address for clients, and a port to publish it on, where Traefik isn't in front. */
  readonly openbao: {
    readonly on: NoInfer<Writer>;
    readonly apiAddress: string;
    readonly publish?: number;
  };
  readonly resticPassword: Redacted.Redacted;
  readonly sealKey: Redacted.Redacted;
}

/** A failed backup: to Discord where it is set up (`LabAlerts`, which comes later), else to syslog. */
const alert: Restic.Alert = {
  command: `${discordAlert} "$1" 2>/dev/null || logger -p user.err -t infra-backup -- "$1"`,
};

/** A machine that backs up, with the key its restic client logs in with. */
const writer = <Name extends string>(name: Name) =>
  Restic.WriterKey(`${name}-backup-key`).pipe(Effect.map((key) => ({ name, key })));

/**
 * What comes up before anything reads a secret (docs/plan.md, "Recovery order"): the restic repository on the storage
 * machine, a client on each machine with data, and OpenBao alone, backed up by its machine's client. The two secrets it
 * takes come from the owner's password manager, so it needs nothing of OpenBao. Beside OpenBao, which every deploy needs
 * too, the database of the deploys' state.
 */
export const Core = <const Writer extends string>(props: CoreProps<Writer>) =>
  Effect.gen(function* () {
    const { storage } = props;
    const own = yield* writer(props.openbao.on);
    const others = yield* Effect.forEach(
      Arr.filter(Record.keys(props.writers), (name) => name !== own.name),
      writer,
      { concurrency: 1 },
    );
    const repository = yield* Restic.Repository("repository", {
      host: storage.host,
      hostKey: storage.hostKey,
      address: storage.address,
      writers: Record.fromEntries(
        Arr.map([own, ...others], ({ name, key }) => [name, key.publicKey] as const),
      ),
      backup: Data.exempt("the backups themselves; off-site copies come later (docs/plan.md)"),
      // On `tank`, which outlives the guests and this stack: kept when the stack goes. A rebuild deploys with
      // adoption, takes it over and restores from it.
    }).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "retain"));

    const client = Effect.fnUntraced(function* (
      { name, key }: { readonly name: Writer; readonly key: Restic.WriterKey },
      from: Restic.Repository,
    ) {
      const target = yield* Guests.target(`${name}-engine`, props.writers[name]);
      return yield* Restic.Client(`${name}-backups`, {
        target,
        repository: from,
        key,
        password: props.resticPassword,
        alert,
      });
    });
    const letIn = yield* MachineFirewallRule("backups-firewall", {
      host: storage.host,
      name: "backups",
      sources: Arr.map(Arr.prepend(others, own), ({ name }) => props.writers[name]),
      port: repository.port,
    });
    // OpenBao's client makes the repository, once the machine lets it in; the others open it after.
    const first = yield* client(own, {
      ...repository,
      address: Output.map(
        Output.all(letIn.host, Output.asOutput(repository.address)),
        ([, address]) => address,
      ),
    });
    const rest = yield* Effect.forEach(
      others,
      (other) =>
        client(other, first.repository).pipe(Effect.map((made) => [other.name, made] as const)),
      { concurrency: 1 },
    );
    const clients = Record.fromEntries([[own.name, first] as const, ...rest]);

    const openbao = yield* Secrets.OpenBaoServer("openbao", {
      target: first.target,
      sealKey: props.sealKey,
      apiAddress: props.openbao.apiAddress,
      ...(props.openbao.publish === undefined ? {} : { publish: props.openbao.publish }),
      backup: first,
    });
    const state = yield* StateDatabase("state", { host: first.target.host, backup: first });
    return {
      repository: first.repository,
      backups: Record.map(clients, (made) => ({ directory: made.directory, ready: made.ready })),
      openbao: { directory: openbao.directory, host: openbao.host, network: openbao.network },
      jobs: { openbao: openbao.data.backup, state: state.backup },
    };
  });

/** What `Core` returns, once deployed: what every service's stack takes. */
export const CoreOutput = Schema.Struct({
  repository: Schema.Struct({
    address: Schema.String,
    port: Schema.Int,
    user: Schema.String,
    path: Schema.String,
    hostKey: Schema.String,
    initialized: Schema.optionalKey(Schema.String),
  }),
  /** The restic client on each machine with data, by its name. */
  backups: Schema.Record(
    Schema.String,
    Schema.Struct({ directory: Schema.String, ready: Schema.String }),
  ),
  openbao: Schema.Struct({
    directory: Schema.String,
    host: Schema.String,
    network: Schema.String,
  }),
});
export type CoreOutput = typeof CoreOutput.Type;

/** `Core` made no restic client on the machine. */
export class NoBackupClient extends Schema.TaggedError<
  NoBackupClient,
  { readonly brand: unique symbol }
>()("NoBackupClient", { machine: Schema.String }) {
  override get message() {
    return `${this.machine} has no restic client: name it in Core's writers`;
  }
}

/** The restic client `Core` made on `machine`, for a service on it (`target`). */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- three values, none of them piped.
export const backupsOn = (core: CoreOutput, machine: string, target: Target) =>
  Effect.fromNullishOr(core.backups[machine]).pipe(
    Effect.mapBoth({
      onFailure: () => NoBackupClient.make({ machine }),
      onSuccess: ({ directory, ready }): Restic.Client => ({
        target,
        directory,
        ready,
        repository: core.repository,
      }),
    }),
  );
