// Backups (docs/plan.md, "Target architecture": Backups; quirk 7): a plain restic repository on the NAS's storage
// (`tank`), which the machines with data write to over SFTP, each pinning the storage machine's host key. No S3, no
// DNS name and no proxy in the path: a writer reaches the repository at an address, or not at all.
//
// - `Repository`, on the storage machine: an SFTP-only account jailed in the repository's directory, which accepts
//   only the writers' keys.
// - `Client`, on each machine with data: its key, the repository's password (from OpenBao), the pinned host key,
//   and restic in a container (`image`), run by a script (`<directory>/restic`).
// - `Job`, one per backup a component declares (Data.ts): a script crond runs nightly, which dumps where needed,
//   backs the data up and forgets old snapshots (7 daily, 4 weekly, 6 monthly). A failure runs the alert hook.
// - `snapshots`, `restore` and `check`: what a restore needs, over the client's machine.
//
// Replaces infra-as-script's services/backups (restic into RustFS through Traefik, run by the Proxmox machines).
import { adopt } from "alchemy/AdoptPolicy";
import { KeyPair } from "alchemy/KeyPair";
import * as Namespace from "alchemy/Namespace";
import * as Output from "alchemy/Output";
import { RemovalPolicy } from "alchemy/RemovalPolicy";
import * as RemovalPolicies from "alchemy/RemovalPolicy";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import type * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Host from "../Host/index.ts";
import { quote, SshClient } from "../Ssh/SshClient.ts";
import * as Data from "./Data.ts";
import { type PinnedImage, pinnedImage, type Target, type Value } from "./Target.ts";

/** restic, with an OpenSSH client for SFTP. */
export const image: PinnedImage = {
  name: "docker.io/restic/restic",
  tag: "0.20.0@sha256:93999df80d4ac6cb148e82d2ef1fe6a81996f17ff535e772723538211b31555a",
};

/** How many snapshots of each job `forget` keeps (infra-as-script's services/backups). */
export const retention = { daily: 7, weekly: 4, monthly: 6 } as const;

/** Inside the restic container. */
const sshDirectory = "/root/.ssh";
const passwordFile = "/run/restic/password";
const cacheDirectory = "/cache";
/** The ssh_config alias of the repository's machine. */
const repositoryAlias = "repository";
/** Where a job's data is, inside the container: also the path its snapshots record. */
const backupPath = (job: string) => `/backup/${job}`;

/** A value that can't work: a host key, a name, a path. Fails the plan, before anything is written. */
export class InvalidRestic extends Schema.TaggedError<
  InvalidRestic,
  { readonly brand: unique symbol }
>()("InvalidRestic", {
  prop: Schema.String,
  problem: Schema.String,
}) {
  override get message(): string {
    return `restic: ${this.prop}: ${this.problem}`;
  }
}

/** restic answered something `snapshots` or `restore` can't read. */
export class ResticOutputError extends Schema.TaggedError<
  ResticOutputError,
  { readonly brand: unique symbol }
>()("ResticOutputError", {
  host: Schema.String,
  message: Schema.String,
}) {}

const invalid = (prop: string, problem: string) => InvalidRestic.make({ prop, problem });

/** A name usable as a file name, a user name, a restic tag and a run-parts script name. */
const validName = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** An absolute path with no spaces, quotes, commas or colons (it goes into `docker run --mount`). */
const validPath = /^\/[A-Za-z0-9._/-]*[A-Za-z0-9._-]$/;
const validHostKey = /^ssh-ed25519 [A-Za-z0-9+/]+={0,2}$/;

const checkName = (prop: string, value: string) =>
  validName.test(value)
    ? Effect.succeed(value)
    : invalid(prop, `"${value}" is not a name (lowercase letters, digits, - and _, up to 32)`);

const checkPath = (prop: string, value: string) =>
  validPath.test(value) && !Str.includes("//")(value)
    ? Effect.succeed(value)
    : invalid(prop, `"${value}" is not an absolute path of letters, digits, . _ - and /`);

// ---------------------------------------------------------------------------------------------------------------
// Writer keys

export interface WriterKey {
  /** The private key, PKCS#8 PEM, which OpenSSH reads. */
  readonly privateKey: Value<Redacted.Redacted>;
  /** The public key in OpenSSH's format, `ssh-ed25519 AAAA…`, for the repository's `writers`. */
  readonly publicKey: Value<string>;
}

/** A 32-bit big-endian length, as SSH's wire format writes one before each string. */
const lengthPrefixed = (bytes: Uint8Array) => {
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length);
  out.set(bytes, 4);
  return out;
};

/** What an Ed25519 SubjectPublicKeyInfo holds before the key's 32 bytes (RFC 8410). */
const ed25519Prefix = "302a300506032b6570032100";

/**
 * An Ed25519 public key, PEM SubjectPublicKeyInfo (what `KeyPair` makes), in OpenSSH's one-line format. Throws on
 * anything else: `KeyPair` with `ed25519` makes nothing else.
 */
export const openSshPublicKey = (pem: string): string => {
  const body = Arr.join(
    Arr.filter(Str.split(Str.trim(pem), "\n"), (line) => !Str.startsWith("-----")(line)),
    "",
  );
  const der = Result.getOrThrow(Base64.decode(body));
  const hex = Arr.join(
    Arr.map([...der.subarray(0, 12)], (byte) => Str.padStart(byte.toString(16), 2, "0")),
    "",
  );
  if (der.length !== 44 || hex !== ed25519Prefix) {
    throw new Error("not an Ed25519 public key (SubjectPublicKeyInfo)");
  }
  const type = new TextEncoder().encode("ssh-ed25519");
  const blob = new Uint8Array([...lengthPrefixed(type), ...lengthPrefixed(der.subarray(12))]);
  return `ssh-ed25519 ${Base64.encode(blob)}`;
};

/**
 * An Ed25519 key a client logs in to the repository with: made once, then kept sealed in state (Alchemy's
 * `KeyPair`; `Components.providers` registers its provider). Losing the state makes a new key, which the next
 * deploy authorizes in place of the old one.
 */
export const WriterKey = (id: string) =>
  Effect.gen(function* () {
    const keys = yield* KeyPair(id, { algorithm: "ed25519" });
    const key: WriterKey = {
      privateKey: keys.privateKey,
      publicKey: Output.map(keys.publicKey, openSshPublicKey),
    };
    return key;
  });

// ---------------------------------------------------------------------------------------------------------------
// The repository, on the storage machine

export interface RepositoryProps {
  /**
   * The machine with the storage, as SSH names it: torus, with `tank` (no Docker there); in the dev stage, a guest.
   */
  readonly host: string;
  /**
   * The machine's SSH host key, as writers pin it: `ssh-ed25519 AAAA…` (its `/etc/ssh/ssh_host_ed25519_key.pub`,
   * without the comment). A new key needs a deploy before writers reach it again.
   */
  readonly hostKey: string;
  /** The public key of each writer (`WriterKey(...).publicKey`), by a name for it. */
  readonly writers: Readonly<Record<string, Value<string>>>;
  /** Where writers reach it: an address, no DNS name. @default host */
  readonly address?: string;
  /** @default 22 */
  readonly port?: number;
  /**
   * The SFTP account's jail, root's; the repository is `repository` in it, the account's.
   * @default "/tank/backups/restic"
   */
  readonly directory?: string;
  /** The SFTP account. @default "restic" */
  readonly user?: string;
  /**
   * Why the repository has no backup of its own (rule 7): it is the backups; say where its copies are, or that they
   * come later.
   */
  readonly backup: Data.Exempt;
}

/** What a client needs to reach the repository. */
export interface Repository {
  /** Settles once the machine accepts the writers: clients wait for it. */
  readonly address: Value<string>;
  readonly port: number;
  readonly user: string;
  /** The repository's path in the SFTP jail. */
  readonly path: string;
  readonly hostKey: string;
  /**
   * Settles once a client has made the repository, or found it. Missing on what `Repository` returns: the client given
   * that makes the repository. Every other client is given `first.repository` instead, which has it, and waits for
   * the first, so that two writers never both make one.
   */
  readonly initialized?: Value<string>;
}

/**
 * The restic repository on `host`: a directory owned by an SFTP-only account (no shell, no forwarding, jailed in
 * `directory`) that logs in only with the writers' keys. The repository itself is made by the first client.
 *
 * The repository is data (rule 7): removing this keeps the directory and the snapshots in it, and removes the
 * account and its settings; see Data.ts for removal policies.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const Repository = (id: string, props: RepositoryProps) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const { host } = props;
      const user = yield* checkName("user", props.user ?? "restic");
      const jail = yield* checkPath("directory", props.directory ?? "/tank/backups/restic");
      const hostKey = Str.trim(props.hostKey);
      if (!validHostKey.test(hostKey)) {
        return yield* invalid("hostKey", "not an ssh-ed25519 public key (`ssh-ed25519 AAAA…`)");
      }
      const port = props.port ?? 22;
      if (!Number.isInteger(port) || port < 1 || port > 65_535) {
        return yield* invalid("port", `${port} is not a port`);
      }
      if (Str.isEmpty(Str.trim(props.backup.reason))) {
        return yield* invalid("backup", "an exemption needs a reason");
      }
      const writers = Record.toEntries(props.writers);
      for (const [name] of writers) yield* checkName(`writers.${name}`, name);
      if (!Arr.isArrayNonEmpty(writers)) return yield* invalid("writers", "name at least one");
      const repository = `${jail}/repository`;
      const policy = yield* Data.dataPolicy;

      const account = yield* Host.Command("account", {
        host,
        run: addUser({ name: user, home: jail, unlocked: true }),
        check: `id -u ${user} >/dev/null 2>&1`,
        undo: deleteUser(user),
      });
      // The jail and every directory above it must be root's and writable by root alone (sshd's ChrootDirectory).
      const storage = yield* Host.Command("storage", {
        host: account.host,
        run: Arr.join(
          [
            // The jail's parent is the storage's (a dataset): never made here.
            `[ -d "$(dirname ${quote(jail)})" ] || { echo "$(dirname ${quote(jail)}) is missing" >&2; exit 1; }`,
            `mkdir -p ${quote(repository)}`,
            `chown root:root ${quote(jail)} && chmod 0755 ${quote(jail)}`,
            `chown -R ${user}:${user} ${quote(repository)} && chmod 0700 ${quote(repository)}`,
          ],
          " && ",
        ),
        check: `[ -d ${quote(repository)} ] && [ "$(stat -c '%U %a' ${quote(jail)})" = 'root 755' ] && [ "$(stat -c '%U %a' ${quote(repository)})" = '${user} 700' ]`,
        undo: `rm -rf ${quote(repository)} && rmdir ${quote(jail)}`,
      }).pipe(Effect.provideService(RemovalPolicy, policy));

      const keysPath = `/etc/ssh/infra-as-effect-${user}.keys`;
      const keys = yield* Host.File("writers", {
        host: storage.host,
        path: keysPath,
        // `restrict`: no forwarding, no terminal, whatever sshd allows otherwise.
        content: Output.map(
          Output.all(...Arr.map(writers, ([, key]) => Output.asOutput(key))),
          (found) =>
            Arr.join(
              Arr.map(
                Arr.zip(
                  Arr.map(writers, ([name]) => name),
                  found,
                ),
                ([name, key]) => `restrict ${key} ${name}\n`,
              ),
              "",
            ),
        ),
      });
      const settings = yield* Host.File("sshd-settings", {
        host: keys.host,
        path: `/etc/ssh/sshd_config.d/infra-as-effect-${user}.conf`,
        content: `# Managed by infra-as-effect (src/Components/Restic.ts): ${user} writes the restic repository over SFTP.
Match User ${user}
\tAuthorizedKeysFile ${keysPath}
\tAuthenticationMethods publickey
\t# Its keys alone: no certificate, which the machine's own CA (TrustedUserCAKeys) could sign for this account.
\tPubkeyAcceptedAlgorithms ssh-ed25519
\tChrootDirectory ${jail}
\tForceCommand internal-sftp
\tAllowTcpForwarding no
\tAllowAgentForwarding no
\tX11Forwarding no
\tPermitTTY no
`,
      });
      // sshd is the machine's: enabled before this and left running after it.
      const sshd = yield* Host.Service("sshd", {
        host: settings.host,
        name: "sshd",
        restartOn: [settings.revision],
      }).pipe(adopt(true), RemovalPolicies.retain());

      const reach: Repository = {
        address: Output.map(sshd.host, () => props.address ?? host),
        port,
        user,
        path: "/repository",
        hostKey,
      };
      return reach;
    }),
  );

/**
 * Adds a system account with no shell and no home on disk, and its group, on Alpine (BusyBox) or Debian. `uid` is
 * also the group's id. `unlocked`: no password at all, so sshd takes keys for it (it refuses a locked account; it
 * takes no passwords anyway).
 */
export const addUser = (options: {
  readonly name: string;
  readonly home: string;
  readonly uid?: number;
  readonly unlocked?: boolean;
}) => {
  const { name, home, uid } = options;
  const debian = Arr.join(
    [
      `groupadd --system${uid === undefined ? "" : ` --gid ${uid}`} ${name}`,
      `useradd --system --gid ${name}${uid === undefined ? "" : ` --uid ${uid}`} --no-create-home --home-dir ${quote(home)} --shell /usr/sbin/nologin ${name}`,
    ],
    " && ",
  );
  const alpine = Arr.join(
    [
      `addgroup -S${uid === undefined ? "" : ` -g ${uid}`} ${name}`,
      `adduser -S -D -H -h ${quote(home)} -s /sbin/nologin -G ${name}${uid === undefined ? "" : ` -u ${uid}`} ${name}`,
    ],
    " && ",
  );
  const made = `if command -v useradd >/dev/null; then ${debian}; else ${alpine}; fi`;
  return options.unlocked === true ? `${made} && passwd -d ${name} >/dev/null` : made;
};

/** Deletes an account `addUser` made, and its group. */
export const deleteUser = (name: string) =>
  Arr.join(
    [
      `if command -v userdel >/dev/null; then userdel ${name}; else deluser ${name}; fi`,
      `if grep -q '^${name}:' /etc/group; then if command -v groupdel >/dev/null; then groupdel ${name}; else delgroup ${name}; fi; fi`,
    ],
    " && ",
  );

// ---------------------------------------------------------------------------------------------------------------
// The client, on each machine with data

/** What runs when a backup fails: a shell command on the data's machine, the message in `"$1"`. */
export interface Alert {
  readonly command: string;
}

/** The stub until Discord's comes: the message goes to syslog. */
export const syslogAlert: Alert = { command: `logger -p user.err -t infra-backup -- "$1"` };

export interface ClientProps {
  /** The machine with the data. */
  readonly target: Target;
  /** What `Repository` returns for the first client, which makes the repository; `first.repository` for others. */
  readonly repository: Repository;
  /** Its key: give the same key's `publicKey` to the repository's `writers`. */
  readonly key: WriterKey;
  /** The repository's password, from OpenBao (`kv/services/backups`). Without it no snapshot can be read. */
  readonly password: Value<Redacted.Redacted>;
  /** @default syslogAlert */
  readonly alert?: Alert;
  /** Where its settings and scripts are, root's alone. @default "/etc/infra-backup" */
  readonly directory?: string;
}

/** A client: what `Data.backup` takes, and where its scripts are. */
export interface Client {
  readonly target: Target;
  readonly directory: string;
  /** Settles once the client reaches the repository and the repository exists: jobs wait for it. */
  readonly ready: Value<string>;
  /** The repository, made: what every other client takes. */
  readonly repository: Repository;
}

/** Writes the repository's client settings, made once per machine. */
const sshConfig = (
  repository: Repository,
  address: string,
) => `# Managed by infra-as-effect (src/Components/Restic.ts).
Host ${repositoryAlias}
\tHostName ${address}
\tPort ${repository.port}
\tUser ${repository.user}
\tIdentityFile ${sshDirectory}/id_ed25519
\tIdentitiesOnly yes
\tUserKnownHostsFile ${sshDirectory}/known_hosts
\tGlobalKnownHostsFile /dev/null
\tStrictHostKeyChecking yes
\tHostKeyAlgorithms ssh-ed25519
\tCheckHostIP no
\tBatchMode yes
\tServerAliveInterval 60
`;

/**
 * restic in its container, with the client's settings: `restic [--mount SPEC]... -- ARGS`, each SPEC as `docker run
 * --mount` takes it. `--mount`, not `-v`: a bind mount whose source is missing fails instead of backing up an empty
 * directory Docker made for it.
 */
const wrapper = (options: {
  readonly directory: string;
  readonly image: string;
  readonly cache: string;
  readonly repository: string;
}) => `#!/bin/sh
# Managed by infra-as-effect (src/Components/Restic.ts): restic in its container, with this machine's repository,
# password and key. Usage: $0 [--mount SPEC]... -- RESTIC-ARGUMENTS..., each SPEC as docker run --mount takes it.
set -eu
mounts=""
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do
\tif [ "$1" != "--mount" ] || [ "$#" -lt 2 ]; then
\t\techo "usage: $0 [--mount SPEC]... -- RESTIC-ARGUMENTS..." >&2
\t\texit 64
\tfi
\tmounts="$mounts --mount $2"
\tshift 2
done
[ "$#" -gt 0 ] && shift
# The host's network: the repository is at an address of the lab, and the container's own would add NAT only.
# $mounts unquoted on purpose: one word per option (the paths have no spaces).
exec docker run --rm --network host --log-driver none \\
\t--mount type=bind,source=${options.directory}/ssh,target=${sshDirectory},readonly \\
\t--mount type=bind,source=${options.directory}/password,target=${passwordFile},readonly \\
\t--mount type=volume,source=${options.cache},target=${cacheDirectory} \\
\t-e RESTIC_REPOSITORY=${options.repository} \\
\t-e RESTIC_PASSWORD_FILE=${passwordFile} \\
\t-e RESTIC_CACHE_DIR=${cacheDirectory} \\
\t$mounts ${options.image} "$@"
`;

/**
 * The restic client on `target`: its settings in `directory` (root's alone), restic's image and a cache volume, and
 * crond running. Its first deploy makes the repository if there is none: a wrong host key, key or password fails it.
 * Removing it keeps the repository.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const Client = (id: string, props: ClientProps) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const { target, repository } = props;
      const dir = yield* checkPath("directory", props.directory ?? "/etc/infra-backup");
      const alert = props.alert ?? syslogAlert;
      const d = quote(dir);
      const ssh = `${dir}/ssh`;

      const made = yield* Host.Command("directory", {
        host: target.host,
        run: `mkdir -p ${quote(ssh)} && chmod 0700 ${d} ${quote(ssh)}`,
        check: `[ -d ${quote(ssh)} ] && [ "$(stat -c %a ${d} ${quote(ssh)})" = "$(printf '700\\n700')" ]`,
        undo: `rmdir ${quote(ssh)} ${d}`,
      });
      const password = yield* Host.File("password", {
        host: made.host,
        path: `${dir}/password`,
        content: props.password,
        mode: "0600",
      });
      const key = yield* Host.File("key", {
        host: made.host,
        path: `${ssh}/id_ed25519`,
        content: props.key.privateKey,
        mode: "0600",
      });
      const hostPattern = (address: string) =>
        repository.port === 22 ? address : `[${address}]:${repository.port}`;
      const knownHosts = yield* Host.File("known-hosts", {
        host: made.host,
        path: `${ssh}/known_hosts`,
        content: Output.map(
          Output.asOutput(repository.address),
          (address) => `${hostPattern(address)} ${repository.hostKey}\n`,
        ),
        mode: "0600",
      });
      const config = yield* Host.File("ssh-config", {
        host: made.host,
        path: `${ssh}/config`,
        content: Output.map(Output.asOutput(repository.address), (address) =>
          sshConfig(repository, address),
        ),
        mode: "0600",
      });
      const alertScript = yield* Host.File("alert", {
        host: made.host,
        path: `${dir}/alert`,
        content: `#!/bin/sh
# Managed by infra-as-effect (src/Components/Restic.ts): a backup failed; the message is in "$1".
${alert.command}
`,
        mode: "0700",
      });

      const loaded = yield* pinnedImage("image", image, target);
      const cache = yield* Data.volume("cache", {
        target,
        backup: Data.exempt("restic's cache: restic rebuilds it from the repository"),
      });

      // Waits for every file it reads, the image and the cache, so whatever runs it finds them.
      const script = yield* Host.File("restic", {
        host: Output.map(
          Output.all(
            password.path,
            key.path,
            knownHosts.path,
            config.path,
            alertScript.path,
            Output.asOutput(made.host),
          ),
          () => target.host,
        ),
        path: `${dir}/restic`,
        content: Output.map(Output.all(loaded.imageRef, cache.volume.name), ([imageRef, volume]) =>
          wrapper({
            directory: dir,
            image: imageRef,
            cache: volume,
            repository: `sftp:${repositoryAlias}:${repository.path}`,
          }),
        ),
        mode: "0700",
      });

      // Alpine's crond runs /etc/periodic/daily at 02:00. It is the machine's: enabled before this and after it.
      const crond = yield* Host.Service("crond", { host: target.host, name: "crond" }).pipe(
        adopt(true),
        RemovalPolicies.retain(),
      );

      // The first client makes the repository if there is none: `cat config` exits 10 for "no repository". Every
      // other client waits for the first and opens it only. Any other failure (a wrong host key, key or password)
      // fails the deploy with restic's message. A mark records the settings it reached the repository with, so plans
      // don't need the repository, and new settings (a password, a key, an address, an image) reach it again before
      // any job runs on them; the nightly jobs alert when it can't be reached. Removing this removes the mark only:
      // the repository is data.
      const mark = quote(`${dir}/initialized`);
      const restic = quote(`${dir}/restic`);
      const settings = Output.interpolate`${password.revision} ${key.revision} ${knownHosts.revision} ${config.revision} ${script.revision}`;
      const first = repository.initialized === undefined;
      const open = first
        ? `s=0; ${restic} -- cat config >/dev/null || s=$?
case $s in 0) ;; 10) ${restic} -- init >/dev/null || exit $? ;; *) exit $s ;; esac`
        : `${restic} -- cat config >/dev/null || exit $?`;
      const init = yield* Host.Command("init", {
        host: Output.map(
          Output.all(script.host, crond.host, Output.asOutput(repository.initialized)),
          () => target.host,
        ),
        run: Output.interpolate`${open}
echo '${settings}' > ${mark}`,
        check: Output.interpolate`[ "$(cat ${mark} 2>/dev/null)" = '${settings}' ]`,
        undo: `rm -f ${mark}`,
      });

      const client: Client = {
        target,
        directory: dir,
        ready: init.host,
        repository: { ...repository, initialized: init.host },
      };
      return client;
    }),
  );

// ---------------------------------------------------------------------------------------------------------------
// Jobs

/** What a job backs up: a Docker volume by name, or a host directory. */
export type Source = { readonly volume: Value<string> } | { readonly path: string };

export interface JobProps {
  readonly client: Client;
  /** The job's name, unique in the repository: its restic tag and its script's name. */
  readonly name: string;
  readonly source: Source;
  /** Shell that writes a consistent copy into `"$DUMP"`, which is backed up instead of `source` (Data.BackedUp). */
  readonly dump?: Value<string>;
}

/** A backup job: what `snapshots` and `restore` take, once deployed. */
export interface Job {
  readonly kind: "job";
  readonly name: string;
  /** The machine it runs on. */
  readonly host: Value<string>;
  /** Its client's directory there. */
  readonly directory: string;
}

/** What a job's script backs up, settled. */
type Settled = { readonly volume: string } | { readonly path: string };

/** The nightly script of a job. */
const jobScript = (options: {
  readonly name: string;
  readonly directory: string;
  readonly source: Settled;
  readonly dump: string | undefined;
}) => {
  const { name, directory, dump, source } = options;
  const keep = `--keep-daily ${retention.daily} --keep-weekly ${retention.weekly} --keep-monthly ${retention.monthly}`;
  const target = `target=${backupPath("$name")},readonly`;
  // The data must be there: a volume Docker would make empty, or a directory missing (a dataset not mounted), fails
  // the backup instead of recording an empty snapshot that `forget` then keeps in place of the real ones.
  const prepare =
    dump !== undefined
      ? `DUMP=$(mktemp -d "/var/tmp/infra-backup-$name.XXXXXX") || fail "no directory for the dump"
trap 'rm -rf "$DUMP"' EXIT
export DUMP
if ! out=$( (
set -eo pipefail
${dump}
) 2>&1); then fail "the dump failed: $(printf '%s' "$out" | tail -n 3 | tr '\\n' ' ')"; fi
mount="type=bind,source=$DUMP,${target}"`
      : "volume" in source
        ? `volume=${quote(source.volume)}
docker volume inspect "$volume" >/dev/null 2>&1 || fail "volume $volume is missing"
mount="type=volume,source=$volume,${target},volume-nocopy"`
        : `[ -d ${quote(source.path)} ] || fail ${quote(`${source.path} is missing`)}
mount=${quote(`type=bind,source=${source.path},`)}"${target}"`;
  return `#!/bin/sh
# Managed by infra-as-effect (src/Components/Restic.ts): the nightly backup ${name}. crond runs it from
# /etc/periodic/daily; run it by hand for one more backup now. A failure runs the alert hook and exits 1.
set -u
name=${name}
dir=${quote(directory)}
fail() {
\t"$dir/alert" "backup $name on $(hostname) failed: $1"
\techo "backup $name failed: $1" >&2
\texit 1
}
${prepare}
# restic's messages (ssh's among them) on one line, for the alert.
oneLine() { printf '%s' "$1" | tr -s '\\n\\t ' ' ' | cut -c 1-2000; }
if ! err=$("$dir/restic" --mount "$mount" -- backup --quiet --retry-lock 30m --tag "$name" "${backupPath("$name")}" 2>&1 >/dev/null); then
\tfail "restic backup: $(oneLine "$err")"
fi
if ! err=$("$dir/restic" -- forget --quiet --retry-lock 30m --tag "$name" --group-by tags ${keep} --prune 2>&1 >/dev/null); then
\tfail "restic forget: $(oneLine "$err")"
fi
echo "backup $name done"
`;
};

/**
 * The nightly backup `name` on the client's machine: `/etc/periodic/daily/infra-backup-<name>`, which crond runs.
 * Components declare one through `Data`; removing it removes the script, its snapshots stay.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const Job = (id: string, props: JobProps) =>
  Effect.gen(function* () {
    const { client } = props;
    const name = yield* checkName("name", props.name);
    const source: Output.Output<Settled> =
      "volume" in props.source
        ? Output.map(Output.asOutput(props.source.volume), (volume) => ({ volume }))
        : Output.asOutput({ path: yield* checkPath("source", props.source.path) });
    const dump = Output.asOutput(props.dump);
    const script = yield* Host.File(id, {
      host: client.ready,
      // run-parts runs names of letters, digits, - and _ only.
      path: `/etc/periodic/daily/infra-backup-${name}`,
      content: Output.map(Output.all(source, dump), ([from, dumped]) =>
        jobScript({ name, directory: client.directory, source: from, dump: dumped }),
      ),
      mode: "0755",
    });
    const job: Job = { kind: "job", name, host: script.host, directory: client.directory };
    return job;
  });

/** The path of a job's script, to run one more backup now. */
export const jobScriptPath = (name: string) => `/etc/periodic/daily/infra-backup-${name}`;

// ---------------------------------------------------------------------------------------------------------------
// Restoring

/** A deployed job, with its values settled (`stack.deploy` returns them so). */
export interface Deployed {
  readonly name: string;
  readonly host: string;
  readonly directory: string;
}

/** A snapshot, as `restic snapshots --json` lists it. */
export class Snapshot extends Schema.Class<Snapshot, { readonly brand: unique symbol }>(
  "Restic/Snapshot",
)({
  id: Schema.String,
  short_id: Schema.String,
  time: Schema.String,
  hostname: Schema.String,
  paths: Schema.Array(Schema.String),
  tags: Schema.String.pipe(Schema.Array, Schema.optional),
}) {}

const Snapshots = Snapshot.pipe(Schema.Array, Schema.fromJsonString);

const resticOn = (job: Pick<Deployed, "directory">) => quote(`${job.directory}/restic`);

/** The job's snapshots, oldest first. */
export const snapshots = Effect.fn("Restic.snapshots")(function* (job: Deployed) {
  const ssh = yield* SshClient;
  const output = yield* ssh.run(
    job.host,
    `${resticOn(job)} -- snapshots --json --tag ${quote(job.name)}`,
  );
  const found = yield* Schema.decodeEffect(Snapshots)(output).pipe(
    Effect.mapError((cause) =>
      ResticOutputError.make({ host: job.host, message: `restic snapshots: ${cause.message}` }),
    ),
  );
  return Arr.sort(
    found,
    Order.mapInput(Order.String, (snapshot: Snapshot) => snapshot.time),
  );
});

/**
 * Restores a snapshot of the job (an id, or `latest`) into `into`, a directory on the job's machine that is
 * missing or empty, and verifies every restored file against the snapshot (`restic restore --verify`). Returns the
 * snapshot it restored.
 */
export const restore = Effect.fn("Restic.restore")(function* (
  job: Deployed,
  options: { readonly snapshot: string; readonly into: string },
) {
  const ssh = yield* SshClient;
  const into = yield* checkPath("into", options.into);
  if (!/^(?:latest|[0-9a-f]{8,64})$/.test(options.snapshot)) {
    return yield* invalid("snapshot", `"${options.snapshot}" is not a snapshot id or latest`);
  }
  const all = yield* snapshots(job);
  const picked =
    options.snapshot === "latest"
      ? Arr.last(all)
      : Arr.findFirst(
          all,
          (snapshot) =>
            Str.startsWith(options.snapshot)(snapshot.id) || snapshot.short_id === options.snapshot,
        );
  if (Option.isNone(picked)) {
    return yield* ResticOutputError.make({
      host: job.host,
      message: `backup ${job.name} has no snapshot ${options.snapshot}`,
    });
  }
  const snapshot = picked.value;
  yield* ssh.run(
    job.host,
    Arr.join(
      [
        `mkdir -p ${quote(into)}`,
        `if [ -n "$(ls -A ${quote(into)})" ]; then echo ${quote(`${into} is not empty`)} >&2; exit 1; fi`,
        `${resticOn(job)} --mount ${quote(`type=bind,source=${into},target=/restore`)} -- restore ${quote(`${snapshot.id}:${backupPath(job.name)}`)} --target /restore --verify --quiet`,
      ],
      "\n",
    ),
  );
  return snapshot;
});

/** `restic check` of the repository, through a client; with `readData`, every pack is read and its hashes checked. */
export const check = Effect.fn("Restic.check")(function* (
  client: Pick<Deployed, "host" | "directory">,
  options: { readonly readData: boolean },
) {
  const ssh = yield* SshClient;
  return yield* ssh.run(
    client.host,
    `${resticOn(client)} -- check${options.readData ? " --read-data" : ""}`,
  );
});
