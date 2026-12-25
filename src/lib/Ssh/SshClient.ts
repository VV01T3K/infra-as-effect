import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HashMap from "effect/HashMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Str from "effect/String";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as Owner from "../Owner.ts";
import * as Process from "../Process.ts";
import { CertificateAuthority } from "./CertificateAuthority.ts";

/** The client could not open or keep a connection to the host: unreachable, refused, or not trusted. */
export class SshConnectionError extends Schema.TaggedError<
  SshConnectionError,
  { readonly brand: unique symbol }
>()("SshConnectionError", {
  host: Schema.String,
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** A command ran on the host and exited non-zero. */
export class RemoteCommandError extends Schema.TaggedError<
  RemoteCommandError,
  { readonly brand: unique symbol }
>()("RemoteCommandError", {
  host: Schema.String,
  command: Schema.String,
  exitCode: Schema.Int,
  stderr: Schema.String,
}) {
  override get message(): string {
    return `on ${this.host}, \`${this.command}\` exited ${this.exitCode}: ${Str.trim(this.stderr)}`;
  }
}

/** The client's own files could not be set up: its temporary directory, known_hosts, or login key. */
export class SshClientError extends Schema.TaggedError<
  SshClientError,
  { readonly brand: unique symbol }
>()("SshClientError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** A private key and the user certificate that lets it log in. */
export interface Identity {
  /** Path of the private key, or of its public key when the SSH agent (a YubiKey's, say) holds the private one. */
  readonly key: string;
  /** Path of its certificate, as in a `-cert.pub` file. */
  readonly certificate: string;
}

export interface Options {
  readonly identity: Identity;
  /** known_hosts content: `@cert-authority` lines naming the hosts and the CA that signs their keys. */
  readonly knownHosts: string;
  /** The user every command runs as. */
  readonly user: string;
  /**
   * Hosts reached somewhere else than at their name, each still trusted by its name (`HostKeyAlias`): a check stage's
   * Proxmox machine behind a forwarded port.
   */
  readonly aliases?: Readonly<Record<string, { readonly hostName: string; readonly port: number }>>;
  /**
   * The host every other host is reached through (`ProxyJump`): the check stage's Proxmox machine, whose guests this
   * computer has no route to.
   */
  readonly jump?: string;
}

export interface Output {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** How long a host may take to accept a new connection. */
const connectTimeout = "10 seconds";

/**
 * The client's own commands at once on one connection: OpenSSH's default `MaxSessions`. Docker
 * engine hosts allow more, for the Docker CLI's sessions on the same connection (docs/decisions.md).
 */
const sessionsPerConnection = 10;

/** ssh's exit code for its own failures; a remote command can exit with it too (ssh(1), "EXIT STATUS"). */
const sshFailed = 255;

/** ssh_config lines setting `options`; each value quoted as one argument. */
const configLines = (options: Record<string, string>, indent = ""): string =>
  Arr.join(
    Arr.map(Record.toEntries(options), ([key, value]) => `${indent}${key} "${value}"\n`),
    "",
  );

/**
 * The SSH key exchange a quantum computer can't undo later (docs/decisions.md, "Post-quantum"): NIST's ML-KEM joined
 * with X25519. The only one used, by clients and by the guests' servers, so none falls back.
 */
export const postQuantumKex = "mlkem768x25519-sha256";

/** A host name ssh_config can match: no pattern characters, spaces or quotes. */
const plainHost = /^[A-Za-z0-9._:-]+$/;

/** `Host` blocks for `options.aliases` and `options.jump`, after the options for every host. */
const hostBlocks = (options: Pick<Options, "aliases" | "jump">): string => {
  const aliases = Record.toEntries(options.aliases ?? {});
  const blocks = Arr.map(
    aliases,
    ([name, alias]) =>
      `Host ${name}\n${configLines(
        { HostName: alias.hostName, Port: `${alias.port}`, HostKeyAlias: name },
        "\t",
      )}`,
  );
  const jump =
    options.jump === undefined
      ? []
      : [`Host * !${options.jump}\n${configLines({ ProxyJump: options.jump }, "\t")}`];
  return Arr.join([...blocks, ...jump], "");
};

/** Quotes `value` as one word for a POSIX shell. */
export const quote = (value: string): string => `'${Str.replaceAll("'", `'\\''`)(value)}'`;

export class SshClient extends Context.Service<
  SshClient,
  {
    /** An ssh_config file with the client's identity, known_hosts and connections, for `ssh -F` in other programs. */
    readonly config: string;
    /**
     * Runs `script` with the host's login shell; returns its exit code and output, whatever the exit code. Fails
     * if the connection is lost while it runs.
     */
    readonly exec: (
      host: string,
      script: string,
      options?: { readonly stdin?: string },
    ) => Effect.Effect<Output, SshConnectionError>;
    /** Runs `script` with the host's login shell; returns its output, or fails if it exits non-zero. */
    readonly run: (
      host: string,
      script: string,
      options?: { readonly stdin?: string },
    ) => Effect.Effect<string, SshConnectionError | RemoteCommandError>;
  }
>()("infra-as-effect/lib/Ssh/SshClient") {
  /**
   * The OpenSSH client with certificates only, trusting only `options.knownHosts`. One ControlMaster connection per
   * host serves every command; closing the scope ends the connections and deletes the client's files.
   */
  static readonly make = Effect.fn("SshClient.make")(
    function* (options: Options) {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const services = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>();
      // Under /tmp, not $TMPDIR: a control socket's path must fit in a Unix socket address (108 bytes).
      const directory = yield* fs.makeTempDirectoryScoped({
        directory: "/tmp",
        prefix: yield* Owner.prefix("iae-ssh"),
      });
      const knownHosts = path.join(directory, "known_hosts");
      yield* fs.writeFileString(knownHosts, `${Str.trim(options.knownHosts)}\n`);
      // One socket per master connection, nothing else: the finalizer ends every master it finds here.
      const control = path.join(directory, "control");
      yield* fs.makeDirectory(control);
      const config = path.join(directory, "config");
      const named = [
        ...Record.keys(options.aliases ?? {}),
        ...(options.jump === undefined ? [] : [options.jump]),
      ];
      const unplain = Arr.filter(named, (name) => !plainHost.test(name));
      if (Arr.isArrayNonEmpty(unplain)) {
        return yield* SshClientError.make({
          message: `not host names ssh_config can match: ${Arr.join(unplain, ", ")}`,
        });
      }
      yield* fs.writeFileString(
        config,
        configLines({
          IdentityFile: options.identity.key,
          CertificateFile: options.identity.certificate,
          IdentitiesOnly: "yes",
          KexAlgorithms: postQuantumKex,
          BatchMode: "yes",
          StrictHostKeyChecking: "yes",
          UserKnownHostsFile: knownHosts,
          GlobalKnownHostsFile: "/dev/null",
          ConnectTimeout: `${Duration.toSeconds(Duration.fromInputUnsafe(connectTimeout))}`,
          // A host that stops answering ends the connection after 45 seconds instead of hanging a command.
          ServerAliveInterval: "15",
          ServerAliveCountMax: "3",
          // %C: a hash of the local host, remote host, port and user; one socket per host.
          ControlPath: path.join(control, "%C"),
          // The first ssh to reach a host, this client's or another program's, opens its master connection and
          // leaves it running in the background; every later one goes over it.
          ControlMaster: "auto",
          ControlPersist: "yes",
          User: options.user,
        }) + hostBlocks(options),
      );
      const common = ["-F", config];

      // Hosts this client has connected to, each with its free session slots. Connecting holds the lock, so two
      // commands for a host without a master connection open one between them.
      const connected = yield* SynchronizedRef.make(HashMap.empty<string, Semaphore.Semaphore>());

      // What the master connections say, which run on with nobody reading their output: why one ended.
      const log = path.join(directory, "log");
      yield* fs.writeFileString(log, "");
      const said = fs.readFileString(log).pipe(
        Effect.map((text) => Arr.join(Arr.takeRight(Str.split(Str.trim(text), "\n"), 5), "\n")),
        Effect.orElseSucceed(() => ""),
      );

      /** Whether the host's master connection is up: a question to its local socket, not to the host. */
      const masterUp = (host: string) =>
        Process.exec("ssh", [...common, "-O", "check", host]).pipe(
          Effect.provide(services),
          Effect.mapBoth({
            onSuccess: (output) => output.exitCode === 0,
            onFailure: (cause) =>
              SshConnectionError.make({
                host,
                message: `could not run ssh: ${cause.message}`,
                cause,
              }),
          }),
        );

      // Ends every master connection, including those another program opened through the config, before the
      // directory holding their sockets is deleted.
      yield* Effect.addFinalizer(() =>
        fs.readDirectory(control).pipe(
          Effect.flatMap((sockets) =>
            Effect.forEach(
              sockets,
              (socket) =>
                Process.exec("ssh", [
                  ...common,
                  "-o",
                  `ControlPath=${path.join(control, socket)}`,
                  "-O",
                  "exit",
                  socket,
                ]).pipe(Effect.ignore),
              { concurrency: "unbounded", discard: true },
            ),
          ),
          Effect.ignore,
          Effect.provide(services),
        ),
      );

      /** The host's session slots, once its master connection is open; a master that ended is opened again. */
      const connect = (host: string) =>
        SynchronizedRef.modifyEffect(connected, (hosts) =>
          Effect.gen(function* () {
            const known = HashMap.get(hosts, host);
            if (Option.isSome(known) && (yield* masterUp(host))) {
              return [known.value, hosts] as const;
            }
            // Opens the master, or uses one another program opened. Racing another opener, the loser's command runs
            // over a connection of its own.
            const output = yield* Process.exec("ssh", [...common, "-E", log, host, "true"]).pipe(
              Effect.provide(services),
              Effect.mapError((cause) =>
                SshConnectionError.make({
                  host,
                  message: `could not run ssh: ${cause.message}`,
                  cause,
                }),
              ),
            );
            if (output.exitCode !== 0) {
              return yield* SshConnectionError.make({
                host,
                message: `could not connect to ${host}: ${yield* said}`,
              });
            }
            if (Option.isSome(known)) return [known.value, hosts] as const;
            const sessions = yield* Semaphore.make(sessionsPerConnection);
            return [sessions, HashMap.set(hosts, host, sessions)] as const;
          }),
        );

      const exec = Effect.fnUntraced(function* (
        host: string,
        script: string,
        execOptions?: { readonly stdin?: string },
      ) {
        const sessions = yield* connect(host);
        const output = yield* Process.exec(
          "ssh",
          [...common, "-o", "ControlMaster=no", host, "--", script],
          execOptions,
        ).pipe(
          Effect.provide(services),
          Effect.mapError((cause) =>
            SshConnectionError.make({
              host,
              message: `could not run ssh: ${cause.message}`,
              cause,
            }),
          ),
          (effect) => sessions.withPermit(effect),
        );
        if (output.exitCode !== sshFailed) return output;
        // 255 is the command's own exit code if the connection that ran it is still up. An inference: a connection
        // lost between the command's exit and this check reads as lost.
        if (yield* masterUp(host)) return output;
        // ssh logs a reset, a timeout and a protocol error, but not that the host just closed the connection.
        const why: string = Str.trim(`${output.stderr}\n${yield* said}`);
        return yield* SshConnectionError.make({
          host,
          message: `lost the connection to ${host}: ${why === "" ? "closed without a word, so its sshd ended, or ssh here did" : why}`,
        });
      });

      const run = Effect.fnUntraced(function* (
        host: string,
        script: string,
        runOptions?: { readonly stdin?: string },
      ) {
        const output = yield* exec(host, script, runOptions);
        if (output.exitCode !== 0) {
          return yield* RemoteCommandError.make({
            host,
            command: script,
            exitCode: output.exitCode,
            stderr: output.stderr,
          });
        }
        return output.stdout;
      });

      return SshClient.of({ config, exec, run });
    },
    Effect.mapError((cause) =>
      Schema.is(SshClientError)(cause)
        ? cause
        : SshClientError.make({
            message: `could not set up the SSH client: ${cause.message}`,
            cause,
          }),
    ),
  );

  static readonly layer = (options: Options) => Layer.effect(SshClient, SshClient.make(options));
}

/**
 * A fresh login key in a temporary directory, with a certificate from the `CertificateAuthority` for
 * `principals`. Closing the scope deletes both.
 */
export const makeIdentity = Effect.fn("SshClient.makeIdentity")(
  function* (request: {
    readonly principals: ReadonlyArray<string>;
    readonly validity: Duration.Input;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const ca = yield* CertificateAuthority;
    const directory = yield* fs.makeTempDirectoryScoped({
      prefix: yield* Owner.prefix("iae-ssh-identity"),
    });
    const key = path.join(directory, "id_ed25519");
    yield* Process.run("ssh-keygen", [
      "-q",
      "-t",
      "ed25519",
      "-N",
      "",
      "-C",
      "infra-as-effect",
      "-f",
      key,
    ]);
    const publicKey = yield* fs.readFileString(`${key}.pub`);
    const certificate = yield* ca.signUserKey({
      publicKey,
      principals: request.principals,
      validity: request.validity,
    });
    const certificatePath = `${key}-cert.pub`;
    yield* fs.writeFileString(certificatePath, `${certificate}\n`);
    return { key, certificate: certificatePath };
  },
  Effect.mapError((cause) =>
    SshClientError.make({ message: `could not make a login key: ${cause.message}`, cause }),
  ),
);
