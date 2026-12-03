// The SSH transport (docs/plan.md, "Host provider"): the OpenSSH client, certificates only. Hosts are trusted by
// one `@cert-authority` known_hosts line, never on first use. One ControlMaster connection per host serves every
// command of a run; closing the client's scope ends the connections and deletes their sockets.
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HashMap from "effect/HashMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Str from "effect/String";
import * as SynchronizedRef from "effect/SynchronizedRef";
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
}

export interface Output {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** How long a host may take to accept a new connection. */
const connectTimeout = "10 seconds";

/** Sessions one connection carries at once: sshd's default `MaxSessions`. A command past it would connect anew. */
const sessionsPerConnection = 10;

/** ssh's exit code for its own failures; a remote command can exit with it too (ssh(1), "EXIT STATUS"). */
const sshFailed = 255;

/** Quotes `value` as one word for a POSIX shell. */
export const quote = (value: string): string => `'${Str.replaceAll("'", `'\\''`)(value)}'`;

export class SshClient extends Context.Service<
  SshClient,
  {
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
>()("infra-as-effect/Ssh/SshClient") {
  /**
   * A client for `options.user` with `options.identity`, trusting only `options.knownHosts`. It opens a host's
   * connection on the first command for it; closing the scope ends every connection and deletes the client's
   * files.
   */
  static readonly make = Effect.fn("SshClient.make")(
    function* (options: Options) {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const services = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>();
      // Under /tmp, not $TMPDIR: a control socket's path must fit in a Unix socket address (108 bytes).
      const directory = yield* fs.makeTempDirectoryScoped({
        directory: "/tmp",
        prefix: "iae-ssh-",
      });
      const knownHosts = path.join(directory, "known_hosts");
      yield* fs.writeFileString(knownHosts, `${Str.trim(options.knownHosts)}\n`);
      // %C: a hash of the local host, remote host, port and user; one socket per host.
      const controlPath = path.join(directory, "%C");

      const common = [
        "-F",
        "none",
        "-i",
        options.identity.key,
        "-o",
        `CertificateFile=${options.identity.certificate}`,
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        `UserKnownHostsFile=${knownHosts}`,
        "-o",
        "GlobalKnownHostsFile=/dev/null",
        "-o",
        `ConnectTimeout=${Duration.toSeconds(Duration.fromInputUnsafe(connectTimeout))}`,
        // A host that stops answering ends the connection after 45 seconds instead of hanging a command.
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        "-o",
        `ControlPath=${controlPath}`,
        "-l",
        options.user,
      ];

      // Hosts with an open master connection, each with its free session slots. Connecting holds the lock, so two
      // commands for a new host open one connection between them.
      const connected = yield* SynchronizedRef.make(HashMap.empty<string, Semaphore.Semaphore>());

      // Ends every master connection before the directory holding their sockets is deleted.
      yield* Effect.addFinalizer(() =>
        SynchronizedRef.get(connected).pipe(
          Effect.flatMap((hosts) =>
            Effect.forEach(
              HashMap.keys(hosts),
              (host) => Process.exec("ssh", [...common, "-O", "exit", host]).pipe(Effect.ignore),
              { concurrency: "unbounded", discard: true },
            ),
          ),
          Effect.provide(services),
        ),
      );

      /** The host's session slots, once its master connection is open. */
      const connect = (host: string) =>
        SynchronizedRef.modifyEffect(connected, (hosts) =>
          Option.match(HashMap.get(hosts, host), {
            onSome: (sessions) => Effect.succeed([sessions, hosts] as const),
            onNone: () =>
              Effect.gen(function* () {
                // -f returns once the login succeeded and leaves the master in the background until `-O exit`.
                const output = yield* Process.exec("ssh", [
                  ...common,
                  "-o",
                  "ControlMaster=yes",
                  "-o",
                  "ControlPersist=yes",
                  "-N",
                  "-f",
                  host,
                ]).pipe(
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
                    message: `could not connect to ${host}: ${Str.trim(output.stderr)}`,
                  });
                }
                const sessions = yield* Semaphore.make(sessionsPerConnection);
                return [sessions, HashMap.set(hosts, host, sessions)] as const;
              }),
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
        const master = yield* Process.exec("ssh", [...common, "-O", "check", host]).pipe(
          Effect.provide(services),
          Effect.mapError((cause) =>
            SshConnectionError.make({
              host,
              message: `could not run ssh: ${cause.message}`,
              cause,
            }),
          ),
        );
        if (master.exitCode === 0) return output;
        return yield* SshConnectionError.make({
          host,
          message: `lost the connection to ${host}: ${Str.trim(output.stderr)}`,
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

      return SshClient.of({ exec, run });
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
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "iae-ssh-identity-" });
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
