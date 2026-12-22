import { expect } from "bun:test";
import * as Test from "@alchemy.run/test/Bun";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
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
  { timeout: 300_000 },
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

test(
  "every command of a client goes over one connection, which closing the client ends",
  Effect.gen(function* () {
    const { stage, guest, identity } = yield* fixture;
    yield* Effect.gen(function* () {
      const ssh = yield* SshClient.make({ identity, knownHosts: stage.knownHosts, user: "root" });
      // More commands at once than one connection carries sessions: the rest wait for a free one.
      const [results, during] = yield* Effect.all(
        [
          Effect.forEach(
            Arr.makeBy(16, (index) => index),
            (index) => ssh.run(guest.address, `sleep 1; echo "$(hostname) ${index}"`),
            { concurrency: "unbounded" },
          ),
          Effect.sleep("500 millis").pipe(Effect.andThen(openConnections(guest))),
        ],
        { concurrency: "unbounded" },
      );
      expect(Arr.map(results, Str.trim)).toEqual(
        Arr.makeBy(16, (index) => `${guest.name} ${index}`),
      );
      expect(during).toBe(1);
    }).pipe(Effect.scoped);
    const after = yield* openConnections(guest);
    expect(after).toBe(0);
  }),
  { timeout: 60_000 },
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
  { timeout: 60_000 },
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
  { timeout: 60_000 },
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
      const ended = yield* openConnections(guest).pipe(
        Effect.repeat({ until: (count) => count === 0, times: 20 }),
      );
      expect(ended).toBe(0);

      const exit255 = yield* ssh.exec(guest.address, "exit 255");
      expect(exit255.exitCode).toBe(255);
      const [, during] = yield* Effect.all(
        [
          Effect.forEach(
            [1, 2, 3, 4],
            (index) => ssh.run(guest.address, `sleep 1; echo ${index}`),
            {
              concurrency: "unbounded",
            },
          ),
          Effect.sleep("500 millis").pipe(Effect.andThen(openConnections(guest))),
        ],
        { concurrency: "unbounded" },
      );
      expect(during).toBe(1);
    }).pipe(Effect.scoped);
    const after = yield* openConnections(guest);
    expect(after).toBe(0);
  }),
  { timeout: 60_000 },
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
  { timeout: 60_000 },
);
