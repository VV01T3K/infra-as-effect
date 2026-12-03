// A component's data (infra-as-script's rule 7, "Data outlives guests"): every Docker volume and every host directory
// a component keeps data in is declared here, with its backup or the reason it needs none. `backup` is a required
// prop, so a component that declares data without deciding does not compile; components make volumes only through
// `volume` (oxlint.config.ts forbids `Docker.Volume` elsewhere in src/Components).
//
// A backup is a nightly job on the data's machine (Restic.ts): an optional dump that writes a consistent copy (an SQL
// dump of a live database), then the copy, or the data as it is, into the restic repository.
//
// Data outlives its declaration, backed up or exempt: removing or replacing the declaration keeps the volume or
// directory, unless it runs under an explicit removal policy of `destroy` (`Effect.provideService(RemovalPolicy,
// "destroy")`; `protect` is honored too).
import * as Docker from "@alchemy.run/docker";
import * as Namespace from "alchemy/Namespace";
import { RemovalPolicy } from "alchemy/RemovalPolicy";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Host from "../Host/index.ts";
import { quote } from "../Ssh/SshClient.ts";
import * as Restic from "./Restic.ts";
import type { Target, Value } from "./Target.ts";

/** Data that needs no backup, and why, in words a reader can check: it is rebuilt, or kept somewhere else. */
export interface Exempt {
  readonly kind: "exempt";
  readonly reason: string;
}

/** Data backed up every night through the restic client on its machine. */
export interface BackedUp {
  readonly kind: "backedUp";
  readonly client: Restic.Client;
  /**
   * Shell run on the data's machine before each backup, for data that is not consistent while it is in use (a
   * live database): it writes a consistent copy into the directory `"$DUMP"`, and the backup holds that copy
   * instead of the data. Any failure fails the backup.
   */
  readonly dump?: Value<string>;
}

export type Backup = BackedUp | Exempt;

/** Declares data that needs no backup. `reason` says why; it can't be empty. */
export const exempt = (reason: string): Exempt => ({ kind: "exempt", reason });

/** Declares data backed up every night by `client`, the restic client on the data's machine (and `dump`). */
export const backedUp = (options: {
  readonly client: Restic.Client;
  readonly dump?: Value<string>;
}): BackedUp => ({ kind: "backedUp", ...options });

/** A backup declaration that can't work: no reason, or a client on another machine. */
export class InvalidBackup extends Schema.TaggedError<
  InvalidBackup,
  { readonly brand: unique symbol }
>()("InvalidBackup", {
  data: Schema.String,
  problem: Schema.String,
}) {
  override get message(): string {
    return `${this.data}: ${this.problem}`;
  }
}

/** What became of a declaration: the backup job, or the exemption. */
export type Declared = Restic.Job | Exempt;

/** The job's name: the component's namespace and the data's id, e.g. `forgejo-data`. Also its restic tag. */
const jobName = (id: string) =>
  Namespace.CurrentChain.pipe(Effect.map((chain) => Arr.join([...Arr.reverse(chain), id], "-")));

/** The removal policy of data: the one the declaration runs under, `retain` when there is none. */
export const dataPolicy = Effect.serviceOption(RemovalPolicy).pipe(
  Effect.map(Option.getOrElse((): RemovalPolicy["Service"] => "retain")),
);

/** The backup job for data at `source` on `target`, or the exemption, checked. */
const declare = Effect.fnUntraced(function* (
  id: string,
  host: string,
  decision: Backup,
  source: Restic.Source,
) {
  const name = yield* jobName(id);
  if (decision.kind === "exempt") {
    if (Str.isEmpty(Str.trim(decision.reason))) {
      return yield* InvalidBackup.make({ data: name, problem: "an exemption needs a reason" });
    }
    return decision;
  }
  if (decision.client.target.host !== host) {
    return yield* InvalidBackup.make({
      data: name,
      problem: `its data is on ${host}, but its restic client is on ${decision.client.target.host}`,
    });
  }
  const declared: Declared = yield* Restic.Job(`${id}-backup`, {
    client: decision.client,
    name,
    source,
    ...(decision.dump === undefined ? {} : { dump: decision.dump }),
  });
  return declared;
});

/**
 * A Docker volume on `target`, with its backup or the reason it needs none. Returns the volume, and the job or the
 * exemption. Removing it keeps the volume (see the top of this file).
 *
 * @example
 * ```typescript
 * const data = yield* Data.volume("data", { target, backup: Data.backedUp({ client: backups }) });
 * const cache = yield* Data.volume("cache", { target, backup: Data.exempt("rebuilt at start") });
 * ```
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const volume = (id: string, props: { readonly target: Target; readonly backup: Backup }) =>
  Effect.gen(function* () {
    const policy = yield* dataPolicy;
    // oxlint-disable-next-line no-restricted-properties -- the one place components make volumes.
    const made = yield* Docker.Volume(id, { context: props.target.context }).pipe(
      Effect.provideService(RemovalPolicy, policy),
    );
    const declared = yield* declare(id, props.target.host, props.backup, { volume: made.name });
    return { volume: made, backup: declared };
  });

export interface DirectoryProps {
  /** The machine, as SSH names it: a guest, or a Proxmox machine with no Docker. */
  readonly host: string;
  /** Absolute path. Its parent must exist: it is never made here. */
  readonly path: string;
  /** Numeric owner and group: on a Proxmox machine, a guest's id plus its ID mapping's offset. @default 0 */
  readonly uid?: number;
  readonly gid?: number;
  /** Permission bits in octal. @default "0755" */
  readonly mode?: string;
  readonly backup: Backup;
}

/** `stat -c %a` prints the mode without leading zeros. */
const statMode = Str.replace(/^0+(?=\d)/, "");

/**
 * A host directory that holds data, on `host`, with its owner and mode, and its backup or the reason it needs
 * none. A deploy sets the owner and mode of the directory itself, not of what is in it.
 *
 * Removing it keeps the directory and what it holds (see the top of this file).
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const directory = (id: string, props: DirectoryProps) =>
  Effect.gen(function* () {
    const { host, path } = props;
    const name = yield* jobName(id);
    const uid = props.uid ?? 0;
    const gid = props.gid ?? 0;
    const mode = props.mode ?? "0755";
    if (!Str.startsWith("/")(path) || path === "/" || Str.endsWith("/")(path) || /\s/.test(path)) {
      return yield* InvalidBackup.make({
        data: name,
        problem: `${path} is not an absolute path below / without spaces`,
      });
    }
    if (!/^[0-7]{3,4}$/.test(mode)) {
      return yield* InvalidBackup.make({ data: name, problem: `${mode} is not an octal mode` });
    }
    if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid < 0 || gid < 0) {
      return yield* InvalidBackup.make({ data: name, problem: `${uid}:${gid} is not an owner` });
    }
    const p = quote(path);
    const policy = yield* dataPolicy;
    const made = yield* Host.Command(id, {
      host,
      // Never its parent: a dataset that isn't mounted (still locked, say) must not get a folder on the disk below.
      run: `{ [ -d ${p} ] || mkdir ${p}; } && chown ${uid}:${gid} ${p} && chmod ${mode} ${p}`,
      check: `[ -d ${p} ] && [ "$(stat -c '%u:%g %a' ${p})" = '${uid}:${gid} ${statMode(mode)}' ]`,
      undo: `rm -rf ${p}`,
    }).pipe(Effect.provideService(RemovalPolicy, policy));
    const declared = yield* declare(id, host, props.backup, { path });
    return { path, host: made.host, backup: declared };
  });
