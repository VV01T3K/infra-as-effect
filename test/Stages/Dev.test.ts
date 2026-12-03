import { expect } from "bun:test";
import * as Test from "@alchemy.run/test/Bun";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Str from "effect/String";
import * as Process from "../../src/Process.ts";
import { CertificateAuthority } from "../../src/Ssh/CertificateAuthority.ts";
import * as Dev from "../../src/Stages/Dev.ts";

// No stack: the fixtures below live in the harness's shared scope, which it closes after the last test.
const { test, beforeAll } = Test.make({ providers: Layer.empty });

const fixture = beforeAll(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const ca = yield* CertificateAuthority.makeLocal;
    const stage = yield* Dev.make({ guests: 2 }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );

    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "infra-as-effect-dev-test-" });
    const knownHosts = path.join(directory, "known_hosts");
    yield* fs.writeFileString(knownHosts, `${stage.knownHosts}\n`);
    const makeKey = Effect.fnUntraced(function* (name: string) {
      const key = path.join(directory, name);
      yield* Process.run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
      return { key, publicKey: yield* fs.readFileString(`${key}.pub`) };
    });

    // A login key with a certificate for root, and one with none.
    const signed = yield* makeKey("signed");
    const certificate = `${signed.key}-cert.pub`;
    const signedCertificate = yield* ca.signUserKey({
      publicKey: signed.publicKey,
      principals: ["root"],
      validity: "10 minutes",
    });
    yield* fs.writeFileString(certificate, signedCertificate);
    const unsigned = yield* makeKey("unsigned");

    return { stage, knownHosts, signed: signed.key, certificate, unsigned: unsigned.key };
  }),
  { timeout: 300_000 },
);

/** Runs `command` on `address` as root with the OpenSSH client: no config, no agent, our known_hosts only. */
const ssh = (options: {
  readonly address: string;
  readonly key: string;
  readonly certificate?: string;
  readonly knownHosts: string;
  readonly command: ReadonlyArray<string>;
}) =>
  Process.exec("ssh", [
    "-F",
    "none",
    "-i",
    options.key,
    ...(options.certificate === undefined ? [] : ["-o", `CertificateFile=${options.certificate}`]),
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "IdentityAgent=none",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    `UserKnownHostsFile=${options.knownHosts}`,
    "-o",
    "GlobalKnownHostsFile=/dev/null",
    "-o",
    "ConnectTimeout=10",
    `root@${options.address}`,
    "--",
    ...options.command,
  ]);

test(
  "a CA-signed user certificate logs in to a guest that presents a CA-signed host certificate, and runs docker",
  Effect.gen(function* () {
    const { stage, knownHosts, signed, certificate } = yield* fixture;
    const guest = yield* Effect.fromOption(Arr.get(stage.guests, 0));
    const output = yield* ssh({
      address: guest.address,
      key: signed,
      certificate,
      knownHosts,
      command: ["docker", "info", "--format", "'{{.ServerVersion}} {{.Name}}'"],
    });
    expect(output.stderr).toBe("");
    expect(output.exitCode).toBe(0);
    expect(Str.trim(output.stdout)).toMatch(new RegExp(`^\\d+\\.\\d+\\.\\d+ ${guest.name}$`));
  }),
  { timeout: 60_000 },
);

test(
  "a key without a certificate is refused, even when listed in authorized_keys",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { stage, knownHosts, unsigned } = yield* fixture;
    const guest = yield* Effect.fromOption(Arr.get(stage.guests, 0));
    const publicKey = yield* fs.readFileString(`${unsigned}.pub`);
    yield* Process.run(
      "docker",
      [
        "exec",
        "-i",
        guest.name,
        "sh",
        "-c",
        "mkdir -p /root/.ssh && cat > /root/.ssh/authorized_keys",
      ],
      { stdin: publicKey },
    );
    const output = yield* ssh({
      address: guest.address,
      key: unsigned,
      knownHosts,
      command: ["true"],
    });
    expect(output.exitCode).toBe(255);
    expect(output.stderr).toContain("Permission denied (publickey)");
  }),
  { timeout: 60_000 },
);

test(
  "a host certificate from another CA is refused",
  Effect.gen(function* () {
    const { stage, knownHosts, signed, certificate } = yield* fixture;
    const guest = yield* Effect.fromOption(Arr.get(stage.guests, 1));
    // Re-certify the second guest's host key by a CA this run's known_hosts does not trust.
    const other = yield* CertificateAuthority.makeLocal;
    const hostKey = yield* Process.run("docker", [
      "exec",
      guest.name,
      "cat",
      "/etc/ssh/ssh_host_ed25519_key.pub",
    ]);
    const foreignCertificate = yield* other.signHostKey({
      publicKey: hostKey,
      principals: [guest.name, guest.address],
      validity: "10 minutes",
    });
    yield* Dev.installHostCertificate(guest, foreignCertificate);
    const output = yield* ssh({
      address: guest.address,
      key: signed,
      certificate,
      knownHosts,
      command: ["true"],
    });
    expect(output.exitCode).toBe(255);
    expect(output.stderr).toContain("Host key verification failed.");
  }),
  { timeout: 60_000 },
);
