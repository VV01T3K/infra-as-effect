import { expect } from "bun:test";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Str from "effect/String";
import * as Process from "../../../src/lib/Process.ts";
import { CertificateAuthority } from "../../../src/lib/Ssh/CertificateAuthority.ts";
import {
  makeIdentity,
  RemoteCommandError,
  SshClient,
  SshConnectionError,
} from "../../../src/lib/Ssh/SshClient.ts";
import * as Dev from "../../fixtures/DevGuests.ts";
import { eventually } from "../../fixtures/Docker.ts";
import * as Test from "../../fixtures/Harness.ts";
import { describe } from "./certificate.ts";

// No stack: the fixtures below live in the harness's shared scope, which it closes after the last test.
const { test, beforeAll } = Test.make({ providers: Layer.empty });

const fixture = beforeAll(
  Effect.gen(function* () {
    const ca = yield* CertificateAuthority.makeLocal;
    const stage = yield* Dev.make({ name: "ssh-client", guests: 1 }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );
    const identity = yield* makeIdentity({ principals: ["root"], validity: "10 minutes" }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );
    const guest = yield* Effect.fromOption(Arr.get(stage.guests, 0));
    return { ca, stage, guest, identity };
  }),
);

/** SSH connections the guest's sshd holds open, counted from inside the guest. */
const openConnections = (guest: Dev.Guest) =>
  Process.run("docker", [
    "exec",
    guest.name,
    "sh",
    "-c",
    `netstat -tn | awk '$4 ~ /:22$/ && $6 == "ESTABLISHED"' | wc -l`,
  ]).pipe(Effect.map((output) => Number(Str.trim(output))));

/** Waits until the guest's sshd holds no connection: it ends one a moment after the client does. */
const disconnected = (guest: Dev.Guest) =>
  openConnections(guest).pipe(
    Effect.filterOrFail(
      (count) => count === 0,
      (count) => `${count} connections open`,
    ),
    eventually({ container: guest.name }),
  );

/**
 * Runs `commands` commands at once, each printing its number, and returns what they print and how many connections
 * were open while `atOnce` of them ran: they all wait in the guest until that is counted.
 */
const connectionsDuring = Effect.fnUntraced(function* (options: {
  readonly ssh: SshClient["Service"];
  readonly guest: Dev.Guest;
  readonly commands: number;
  readonly atOnce: number;
}) {
  const { ssh, guest, commands, atOnce } = options;
  const directory = yield* Dev.inGuest(guest, "mktemp -d");
  return yield* Effect.all(
    [
      Effect.forEach(
        Arr.makeBy(commands, (index) => index),
        (index) =>
          ssh.run(
            guest.address,
            `touch ${directory}/started-${index}; until [ -e ${directory}/go ]; do sleep 0.1; done; echo "$(hostname) ${index}"`,
          ),
        { concurrency: "unbounded" },
      ),
      Dev.inGuest(guest, `[ "$(ls ${directory} | grep -c started)" = ${atOnce} ]`).pipe(
        eventually({ container: guest.name }),
        Effect.andThen(openConnections(guest)),
        Effect.tap(() => Dev.inGuest(guest, `touch ${directory}/go`)),
      ),
    ],
    { concurrency: "unbounded" },
  );
});

test(
  "every command of a client goes over one connection, which closing the client ends",
  Effect.gen(function* () {
    const { stage, guest, identity } = yield* fixture;
    yield* Effect.gen(function* () {
      const ssh = yield* SshClient.make({ identity, knownHosts: stage.knownHosts, user: "root" });
      // More commands at once than one connection carries sessions: the rest wait for a free one.
      const [results, during] = yield* connectionsDuring({ ssh, guest, commands: 16, atOnce: 10 });
      expect(Arr.map(results, Str.trim)).toEqual(
        Arr.makeBy(16, (index) => `${guest.name} ${index}`),
      );
      expect(during).toBe(1);
    }).pipe(Effect.scoped);
    yield* disconnected(guest);
  }),
);

test(
  "a command gets its standard input and reports its exit code",
  Effect.gen(function* () {
    const { stage, guest, identity } = yield* fixture;
    yield* Effect.gen(function* () {
      const ssh = yield* SshClient.make({ identity, knownHosts: stage.knownHosts, user: "root" });
      const upper = yield* ssh.run(guest.address, "tr a-z A-Z", { stdin: "it's here\n" });
      expect(upper).toBe("IT'S HERE\n");
      const failed = yield* ssh.exec(guest.address, "echo oops >&2; exit 7");
      expect(failed).toEqual({ exitCode: 7, stdout: "", stderr: "oops\n" });
      // ssh's own failure code, but from the command: the connection is still up.
      const own = yield* ssh.exec(guest.address, "exit 255");
      expect(own.exitCode).toBe(255);
      const error = yield* Effect.flip(ssh.run(guest.address, "exit 3"));
      expect(error).toBeInstanceOf(RemoteCommandError);
    }).pipe(Effect.scoped);
  }),
);

test(
  "a login without a certificate from the CA fails",
  Effect.gen(function* () {
    const { stage, guest, identity } = yield* fixture;
    const other = yield* CertificateAuthority.makeLocal;
    const foreign = yield* makeIdentity({ principals: ["root"], validity: "10 minutes" }).pipe(
      Effect.provideService(CertificateAuthority, other),
    );
    const attempts = [
      // The same key, but no certificate at all.
      { key: identity.key, certificate: `${identity.key}-missing-cert.pub` },
      // A certificate from a CA the guest does not trust.
      foreign,
    ];
    for (const attempt of attempts) {
      const error = yield* Effect.gen(function* () {
        const ssh = yield* SshClient.make({
          identity: attempt,
          knownHosts: stage.knownHosts,
          user: "root",
        });
        return yield* ssh.run(guest.address, "true");
      }).pipe(Effect.scoped, Effect.flip);
      expect(error).toBeInstanceOf(SshConnectionError);
      expect(error.message).toContain("Permission denied (publickey)");
    }
  }),
);

test(
  "a login's certificate is for its user and time only, and valid on a machine whose clock runs behind",
  Effect.gen(function* () {
    const { identity } = yield* fixture;
    const fs = yield* FileSystem.FileSystem;
    const certificate = yield* fs.readFileString(identity.certificate);
    const { principals, seconds } = yield* describe(certificate);
    expect(principals).toEqual(["root"]);
    // Its ten minutes from now, and five before.
    expect(seconds).toBe(15 * 60);
  }),
);

test(
  "a machine whose host key no trusted CA signed is refused",
  Effect.gen(function* () {
    const { guest, identity } = yield* fixture;
    const other = yield* CertificateAuthority.makeLocal;
    const error = yield* Effect.gen(function* () {
      const ssh = yield* SshClient.make({
        identity,
        knownHosts: `@cert-authority * ${other.hostCaPublicKey}`,
        user: "root",
      });
      return yield* ssh.run(guest.address, "true");
    }).pipe(Effect.scoped, Effect.flip);
    expect(error).toBeInstanceOf(SshConnectionError);
    expect(error.message).toContain("Host key verification failed");
  }),
);

test(
  "a client whose connection ended opens a new one: commands share it again and a command's own exit 255 is its exit code",
  Effect.gen(function* () {
    const { stage, guest, identity } = yield* fixture;
    yield* Effect.gen(function* () {
      const ssh = yield* SshClient.make({ identity, knownHosts: stage.knownHosts, user: "root" });
      yield* ssh.run(guest.address, "true");
      // The connection ends, as when the guest restarts.
      yield* Process.run("ssh", ["-F", ssh.config, "-O", "exit", guest.address]);
      yield* disconnected(guest);

      const exit255 = yield* ssh.exec(guest.address, "exit 255");
      expect(exit255.exitCode).toBe(255);
      const [, during] = yield* connectionsDuring({ ssh, guest, commands: 4, atOnce: 4 });
      expect(during).toBe(1);
    }).pipe(Effect.scoped);
    yield* disconnected(guest);
  }),
);

test(
  "a command whose connection is lost fails, and says how it was lost",
  Effect.gen(function* () {
    const { stage, guest, identity } = yield* fixture;
    yield* Effect.gen(function* () {
      const ssh = yield* SshClient.make({ identity, knownHosts: stage.knownHosts, user: "root" });
      // The shell's parent is the server's end of the connection.
      const error = yield* Effect.flip(ssh.exec(guest.address, "kill -KILL $PPID; sleep 60"));
      expect(error.message).toContain(
        `lost the connection to ${guest.address}: closed without a word`,
      );
    }).pipe(Effect.scoped);
    yield* disconnected(guest);
  }),
);

test(
  "a server without a post-quantum key exchange is refused",
  Effect.gen(function* () {
    const { stage, guest, identity } = yield* fixture;
    // A second sshd in the guest, with its settings but only the classical exchange.
    yield* Dev.inGuest(
      guest,
      "/usr/sbin/sshd -p 2222 -o KexAlgorithms=curve25519-sha256 -o PidFile=none",
    );
    const error = yield* Effect.gen(function* () {
      const ssh = yield* SshClient.make({
        identity,
        knownHosts: stage.knownHosts,
        user: "root",
        aliases: { [guest.name]: { hostName: guest.address, port: 2222 } },
      });
      return yield* ssh.run(guest.name, "true");
    }).pipe(Effect.scoped, Effect.flip);
    expect(error).toBeInstanceOf(SshConnectionError);
    expect(error.message).toContain("no matching key exchange method");
  }),
);
