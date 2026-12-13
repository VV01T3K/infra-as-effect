// A real Proxmox VE API on this computer: installed once into a cached volume (images/check-pve), each run resumes its
// memory snapshot on a throwaway overlay. Names resolve with public DNS, never this computer's (the lab's).
import { fileURLToPath } from "node:url";
import * as Docker from "@alchemy.run/docker";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Function from "effect/Function";
import * as Hash from "effect/Hash";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import * as DockerImage from "../../src/lib/DockerImage.ts";
import * as Owner from "../../src/lib/Owner.ts";
import * as Process from "../../src/lib/Process.ts";
import type { CertificateAuthority } from "../../src/lib/Ssh/CertificateAuthority.ts";
import type { Options as SshOptions } from "../../src/lib/Ssh/SshClient.ts";
import { docker, hex } from "./Docker.ts";
import * as FixtureStack from "./Stack.ts";

/** Keep the same as infra-as-script's `inventory/hosts.yml` (`proxmox_iso`). */
export const proxmoxIso = {
  file: "proxmox-ve_9.3-1.iso",
  sha256: "cc4fc97b9ac3a5712ad5b665195753571923a18e11f5c2ebb113fdc29a50bd36",
} as const;

/** A running check stage. */
export interface CheckStage {
  /** The API's origin, `https://<container address>:8006`. */
  readonly url: string;
  readonly node: string;
  /** `root@pam!check`, without privilege separation. */
  readonly tokenId: string;
  readonly tokenSecret: Redacted.Redacted;
  /** SHA-256 of the API's certificate, colon-separated hex as Proxmox VE prints it. */
  readonly fingerprint: string;
  /** The node's CA (`/etc/pve/pve-root-ca.pem`), which signed that certificate. */
  readonly certificateAuthority: string;
  /** The Alpine LXC template in local storage, as a volume ID (`local:vztmpl/alpine-…`). */
  readonly template: string;
  /** The Debian LXC template, likewise (`local:vztmpl/debian-…`). */
  readonly debianTemplate: string;
  /** The node's SSH host key (`ssh-ed25519 AAAA…`), as a writer to its restic repository pins it. */
  readonly hostKey: string;
  /** The node's address in the VM's network, which its guests share (10.0.2.0/24). */
  readonly nodeAddress: string;
  /** The stage container's name: its cgroup holds the VM, so its memory is the stage's. */
  readonly container: string;
  /** The stage container's address, which this computer reaches the node's SSH and every `forward` at. */
  readonly address: string;
  /**
   * Forwards a port of the stage container to `port` at `address` in the VM's network (a guest's), and returns
   * where this computer reaches it, `<container address>:<port>`.
   */
  readonly forward: (
    address: string,
    port: number,
    protocol?: "tcp" | "udp",
  ) => Effect.Effect<string, CheckStageError>;
  /**
   * Makes the node take the `CertificateAuthority`'s user certificates for root and present a host certificate from it
   * for its name, as a lab machine already does; returns how an `SshClient` reaches it and, through it, its guests.
   */
  readonly trust: (
    ca: CertificateAuthority["Service"],
  ) => Effect.Effect<
    Pick<SshOptions, "aliases" | "jump"> & { readonly knownHosts: string },
    CheckStageError
  >;
}

export class CheckStageError extends Schema.TaggedError<
  CheckStageError,
  { readonly brand: unique symbol }
>()("CheckStageError", {
  message: Schema.String,
}) {}

/** What `check-pve build` saved next to the install (`/cache/info.json`). */
const Info = Schema.Struct({
  node: Schema.String,
  tokenId: Schema.String,
  tokenSecret: Schema.String,
  fingerprint: Schema.String,
  certificateAuthority: Schema.String,
  template: Schema.String,
  debianTemplate: Schema.String,
  /** The node's ed25519 host key, `ssh-ed25519 AAAA…`. */
  hostKey: Schema.String,
});

/** QEMU's user network gives the VM this address (images/check-pve/answer.toml). */
const nodeAddress = "10.0.2.15";

const imageDirectory = fileURLToPath(new URL("../../images/check-pve", import.meta.url));
const prefix = "infra-as-effect-check";
/** On every volume the stage makes, to find (and prune) them: old caches are left behind. */
const label = prefix;
/** Shared by every run and worktree: downloaded ISOs, named by their SHA-256. */
const isoVolume = `${prefix}-iso`;

/** What the build and the stage's containers share: QEMU's device, and public resolvers only (this computer's
 * resolver and search domain are the lab's). Removed at once: nothing in them is kept. */
const machine = {
  devices: [{ hostPath: "/dev/kvm", containerPath: "/dev/kvm" }],
  dns: ["1.1.1.1", "9.9.9.9"],
  dnsSearch: ["."],
  stopTimeout: 0,
} satisfies Partial<Docker.ContainerProps>;

/** Container names for the stage `name`: unique per checkout and stage. */
const containerPrefix = (name: string) =>
  Effect.map(
    FixtureStack.worktree,
    (worktree) => `${prefix}-${worktree}-${hex(Hash.string(name))}`,
  );

const seconds = (since: number) => `${((performance.now() - since) / 1000).toFixed(1)} s`;

/**
 * Makes sure the image's cache volume holds a complete install and memory snapshot: the first run on a computer
 * builds it (minutes), later runs find it at once, and concurrent runs wait for the one building it (`check-pve
 * build` holds a lock in the volume). Returns the image and its cache volume.
 */
const prepare = Effect.fn("Check.prepare")(
  function* (stageName: string) {
    const since = performance.now();
    const image = yield* DockerImage.buildOnce({
      name: "check-pve",
      directory: imageDirectory,
      buildArgs: {
        PVE_ISO_FILE: proxmoxIso.file,
        PVE_ISO_SHA256: proxmoxIso.sha256,
      },
    });
    // One cache per image content. Not the image ID: each build gets a new one even when every layer is cached. The
    // layers change with the Dockerfile, the scripts, the ISO pin, and packages installed again.
    const layers = yield* docker([
      "image",
      "inspect",
      "--format",
      "{{json .RootFS.Layers}}",
      image,
    ]);
    const cacheVolume = `${prefix}-pve-${Function.pipe(
      new Bun.CryptoHasher("sha256").update(layers).digest("hex"),
      Str.slice(0, 16),
    )}`;

    // Open the build stack before checking `ready` so a killed run that died after publishing `ready` still gets its
    // leftover builder container and volume references cleaned up on the next run.
    const stack = yield* FixtureStack.make(`check-pve-build-${stageName}`, Docker.providers());

    // Fast path: when the cache volume already exists and holds `ready`, skip deploying a build container.
    const volumeExists = yield* Process.exec("docker", ["volume", "inspect", cacheVolume]).pipe(
      Effect.map((output) => output.exitCode === 0),
    );
    if (volumeExists) {
      const ready = yield* Process.exec("docker", [
        "run",
        "--rm",
        "--dns-search",
        ".",
        "--volume",
        `${cacheVolume}:/cache:ro`,
        "--entrypoint",
        "test",
        image,
        "-f",
        "/cache/ready",
      ]).pipe(Effect.map((output) => output.exitCode === 0));
      if (ready) {
        yield* Effect.logInfo(`check stage: ${cacheVolume} ready after ${seconds(since)}`);
        return { image, cacheVolume };
      }
    }

    yield* docker(["volume", "create", "--label", label, cacheVolume]);
    yield* docker(["volume", "create", "--label", label, isoVolume]);

    // Created by the fixture stack, so the scope (or the next run) alone removes it; started attached, so the build's
    // progress shows.
    const name = `${yield* containerPrefix(stageName)}-build`;
    yield* stack.deploy(
      Docker.Container("build", {
        ...machine,
        name,
        image,
        command: ["build"],
        tmpfs: [{ path: "/ram", size: "8g" }],
        volumes: [
          { hostPath: cacheVolume, containerPath: "/cache" },
          { hostPath: isoVolume, containerPath: "/iso" },
        ],
      }),
    );
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const build = yield* spawner.spawn(ChildProcess.make("docker", ["start", "--attach", name]));
    const exitCode = yield* build.all.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => Effect.logInfo(line)),
      Effect.andThen(build.exitCode),
    );
    if (exitCode !== 0) {
      return yield* CheckStageError.make({ message: `check-pve build exited with ${exitCode}` });
    }
    yield* Effect.logInfo(`check stage: ${cacheVolume} ready after ${seconds(since)}`);
    return { image, cacheVolume };
  },
  Effect.scoped,
  Effect.catchTags({
    PlatformError: (cause) =>
      Effect.fail(CheckStageError.make({ message: `could not run docker: ${cause.message}` })),
    FixtureStackError: (cause) => Effect.fail(CheckStageError.make({ message: cause.message })),
  }),
);

/**
 * Bun's fetch options for a running check stage: trust only its CA and only the certificate with its fingerprint.
 * Provide it as `FetchHttpClient.RequestInit` to the code that calls the API.
 */
export const requestInit = (
  stage: Pick<CheckStage, "certificateAuthority" | "fingerprint">,
): BunFetchRequestInit => ({
  tls: {
    ca: stage.certificateAuthority,
    // The certificate names pve.check.invalid, not the address: the fingerprint stands in for the name.
    checkServerIdentity: (_host, certificate) =>
      certificate.fingerprint256 === stage.fingerprint
        ? undefined
        : new Error(`certificate ${certificate.fingerprint256} is not ${stage.fingerprint}`),
  },
});

/**
 * Brings the check stage up for the enclosing scope as the fixture stack `name` (test/fixtures/Stack.ts): resumes the
 * cached snapshot in a new container and waits until the API answers the stage's token. Closing the scope removes the
 * container and its overlay; after a killed run, the next run of the same name does. Stages that may run at once need
 * names of their own.
 */
export const stage = Effect.fn("Check.stage")(function* (stageName: string) {
  const { image, cacheVolume } = yield* prepare(stageName);

  const since = performance.now();
  const name = yield* containerPrefix(stageName);
  const stack = yield* FixtureStack.make(`check-pve-${stageName}`, Docker.providers()).pipe(
    Effect.mapError((cause) => CheckStageError.make({ message: cause.message })),
  );
  // On a network of its own, outside Docker's address pools: QEMU hands a forwarded connection on from this computer's
  // address on it, and a guest's Docker engine takes the default pools' addresses for its own networks, so an
  // answer to an address in them would stay in the guest.
  yield* stack
    .deployOnSubnet((subnet) =>
      Effect.gen(function* () {
        const network = yield* Docker.Network("network", {
          name,
          ipam: { config: [{ subnet }] },
        });
        return yield* Docker.Container("pve", {
          ...machine,
          name,
          image,
          command: ["resume"],
          networks: [{ name: network.name }],
          volumes: [{ hostPath: cacheVolume, containerPath: "/cache", readOnly: true }],
          start: true,
        });
      }),
    )
    .pipe(Effect.mapError((cause) => CheckStageError.make({ message: cause.message })));

  const info = yield* docker(["exec", name, "cat", "/cache/info.json"]).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Info))),
    Effect.catchTag("SchemaError", (cause) =>
      Effect.fail(CheckStageError.make({ message: `unreadable stage info: ${cause.message}` })),
    ),
  );

  // The API at the container's own address, as the node's SSH and every forward: Docker's port proxy resets some
  // connections when a deploy opens dozens at once.
  const address = yield* docker([
    "inspect",
    "--format",
    "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
    name,
  ]).pipe(Effect.mapError((cause) => CheckStageError.make({ message: cause.message })));
  const url = `https://${address}:8006`;

  // QEMU accepts connections while the snapshot loads and they stall, so the API is asked only once `check-pve
  // resume` says the VM runs. The snapshot was taken with the API answering, so it answers at once.
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const resumed = yield* spawner
    .streamLines(ChildProcess.make("docker", ["logs", "--follow", name]))
    .pipe(
      Stream.takeUntil((line) => line === "CHECK-PVE-RESUMED"),
      Stream.runLast,
      Effect.map(Option.contains("CHECK-PVE-RESUMED")),
      Effect.timeoutOrElse({
        duration: Duration.minutes(2),
        orElse: () => Effect.succeed(false),
      }),
      Effect.catchTag("PlatformError", () => Effect.succeed(false)),
    );
  if (!resumed) {
    // `check-pve resume` says why on stderr, which `docker logs` passes on as its own.
    const logs = yield* Process.exec("docker", ["logs", "--tail", "20", name]).pipe(
      Effect.map(({ stdout, stderr }) => Str.trim(`${stdout}\n${stderr}`) || "(no logs)"),
      Effect.orElseSucceed(() => "(no logs)"),
    );
    const state = yield* docker([
      "inspect",
      "--format",
      "{{.State.Status}} {{.State.ExitCode}}",
      name,
    ]).pipe(Effect.orElseSucceed(() => "unknown"));
    return yield* CheckStageError.make({
      message: `the VM did not resume (container ${state}): ${logs}`,
    });
  }
  yield* HttpClient.get(`${url}/api2/json/version`, {
    headers: { authorization: `PVEAPIToken=${info.tokenId}=${info.tokenSecret}` },
  }).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.catchTag("HttpClientError", (cause) =>
      Effect.fail(CheckStageError.make({ message: `the API did not answer: ${cause.message}` })),
    ),
    Effect.provideService(FetchHttpClient.RequestInit, requestInit(info)),
  );
  yield* Effect.logInfo(`check stage: ${url} answered ${seconds(since)} after resuming`);

  const processes = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>();
  const forward = (to: string, toPort: number, protocol: "tcp" | "udp" = "tcp") =>
    docker(["exec", name, "check-pve", "forward", to, `${toPort}`, protocol]).pipe(
      Effect.mapBoth({
        onSuccess: (local) => `${address}:${local}`,
        onFailure: (cause) =>
          CheckStageError.make({ message: `forwarding ${to}:${toPort}: ${cause.message}` }),
      }),
      Effect.provide(processes),
    );
  const fs = yield* FileSystem.FileSystem;
  const keyDirectory = yield* fs
    .makeTempDirectoryScoped({ prefix: yield* Owner.prefix("iae-check-node") })
    .pipe(Effect.mapError((cause) => CheckStageError.make({ message: cause.message })));
  const nodeKey = `${keyDirectory}/node-key`;
  const knownHosts = `${keyDirectory}/known_hosts`;
  yield* docker(["exec", name, "cat", "/cache/node-key"]).pipe(
    Effect.flatMap((key) => fs.writeFileString(nodeKey, `${key}\n`, { mode: 0o600 })),
    Effect.andThen(fs.writeFileString(knownHosts, `${address} ${info.hostKey}\n`)),
    Effect.mapError((cause) =>
      CheckStageError.make({ message: `the node's key: ${cause.message}` }),
    ),
  );
  const trust = Effect.fnUntraced(
    function* (ca: CertificateAuthority["Service"]) {
      const certificate = yield* ca.signHostKey({
        publicKey: info.hostKey,
        principals: [info.node, nodeAddress],
        validity: "1 day",
      });
      // Before the node's own settings, which sshd reads after the drop-ins: the first value of a setting wins.
      const script = `set -e
cat > /etc/ssh/infra-as-effect-check-user-ca.pub <<'EOF'
${ca.userCaPublicKey}
EOF
cat > /etc/ssh/ssh_host_ed25519_key-cert.pub <<'EOF'
${certificate}
EOF
cat > /etc/ssh/sshd_config.d/00-infra-as-effect-check.conf <<'EOF'
TrustedUserCAKeys /etc/ssh/infra-as-effect-check-user-ca.pub
HostCertificate /etc/ssh/ssh_host_ed25519_key-cert.pub
MaxSessions 64
EOF
systemctl reload ssh
# The resumed clock is where the snapshot stopped it until chrony steps it (first-boot.sh): certificates made now are
# not valid yet before that.
chronyc waitsync 60 0.1 0 1 >/dev/null
`;
      yield* Process.run(
        "ssh",
        [
          "-F",
          "/dev/null",
          "-i",
          nodeKey,
          "-o",
          "IdentitiesOnly=yes",
          "-o",
          "BatchMode=yes",
          "-o",
          `UserKnownHostsFile=${knownHosts}`,
          "-o",
          "StrictHostKeyChecking=yes",
          `root@${address}`,
          "sh -s",
        ],
        { stdin: script },
      );
      return {
        knownHosts: `@cert-authority ${info.node},${nodeAddress},10.0.2.* ${ca.hostCaPublicKey}`,
        aliases: { [info.node]: { hostName: address, port: 22 } },
        jump: info.node,
      };
    },
    Effect.mapError((cause) =>
      CheckStageError.make({ message: `trusting the run's CA on the node: ${cause.message}` }),
    ),
    Effect.provide(processes),
  );
  return {
    ...info,
    url,
    tokenSecret: Redacted.make(info.tokenSecret),
    nodeAddress,
    container: name,
    address,
    forward,
    trust,
  } satisfies CheckStage;
});
