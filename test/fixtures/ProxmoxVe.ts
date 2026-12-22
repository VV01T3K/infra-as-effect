// A real Proxmox VE API on this computer: installed once into a cached volume (images/check-pve), each run resumes its
// memory snapshot on a throwaway overlay. Names resolve with public DNS, never this computer's (the lab's).
import * as os from "node:os";
import { fileURLToPath } from "node:url";
import * as Docker from "@alchemy.run/docker";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Function from "effect/Function";
import * as Hash from "effect/Hash";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import * as MachineTrust from "../../src/Lab/MachineTrust.ts";
import * as DockerImage from "../../src/lib/DockerImage.ts";
import * as Owner from "../../src/lib/Owner.ts";
import * as Process from "../../src/lib/Process.ts";
import type { CertificateAuthority } from "../../src/lib/Ssh/CertificateAuthority.ts";
import { type Options as SshOptions, quote } from "../../src/lib/Ssh/SshClient.ts";
import { addressOn, docker, eventually, hex } from "./Docker.ts";
import * as FixtureStack from "./Stack.ts";

/** Keep the same as infra-as-script's `inventory/hosts.yml` (`proxmox_iso`). */
const proxmoxIso = {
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
  /** The stage's private internal Docker network, where the API, SSH and forwards listen. */
  readonly network: string;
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
const mirrorImageDirectory = fileURLToPath(
  new URL("../../images/check-pkg-mirror", import.meta.url),
);
const prefix = "infra-as-effect-check";
/** On every volume and container the stage and the mirror make, to find them. */
const label = prefix;
/** Shared by every run and worktree: downloaded ISOs, named by their SHA-256. */
const isoVolume = `${prefix}-iso`;

/** Running shared Squid package mirror for this checkout's `images/check-pkg-mirror` content. */
interface PackageMirror {
  readonly name: string;
  readonly network: string;
  readonly address: string;
  readonly cacheVolume: string;
}

const ensureMirrorScript = `set -eu
name=$1; net=$2; vol=$3; image=$4; label=$5
docker network inspect "$net" >/dev/null 2>&1 || docker network create --label "$label" "$net" >/dev/null
docker volume create --label "$label" "$vol" >/dev/null
state=$(docker inspect --format '{{.State.Status}}' "$name" 2>/dev/null || true)
if [ "$state" = running ]; then
  exit 0
fi
if [ -n "$state" ]; then
  if docker start "$name" >/dev/null 2>&1; then
    exit 0
  fi
  docker rm -f "$name" >/dev/null 2>&1 || true
fi
docker run -d \
  --name "$name" \
  --label "$label" \
  --network "$net" \
  --sysctl net.ipv6.conf.all.disable_ipv6=1 \
  --dns 1.1.1.1 --dns 9.9.9.9 --dns-search . \
  --stop-timeout 5 \
  --oom-score-adj 1000 \
  --log-opt max-size=10m --log-opt max-file=2 \
  --volume "$vol:/var/spool/squid" \
  "$image" >/dev/null`;

/**
 * Waits until the mirror container `name`, at `address`, serves: both listeners answer, and Squid can reach the Alpine
 * origin. Squid takes connections before that: until it has the origin's address and has connected to it once, its
 * cache manager reports the peer missing or down, and it answers Alpine requests 502 at once.
 */
export const waitForMirror = Effect.fn("Check.waitForMirror")(function* (
  name: string,
  address: string,
) {
  // Probe both Squid listeners with requests Squid answers locally (no upstream traffic).
  yield* eventually(
    Effect.all(
      [
        HttpClient.get(`http://${address}:3128/`).pipe(
          Effect.filterOrFail(
            (res) => res.status === 400 || res.status === 403,
            (res) =>
              CheckStageError.make({
                message: `unexpected status ${res.status} on Squid forward port`,
              }),
          ),
        ),
        HttpClient.post(`http://${address}:3129/`).pipe(
          Effect.filterOrFail(
            (res) => res.status === 403,
            (res) =>
              CheckStageError.make({
                message: `unexpected status ${res.status} on Squid Alpine port`,
              }),
          ),
        ),
      ],
      { concurrency: "unbounded" },
    ),
    { every: "100 millis", within: "30 seconds" },
  );
  yield* eventually(
    docker([
      "exec",
      name,
      "wget",
      "-q",
      "-O",
      "-",
      "http://127.0.0.1:3128/squid-internal-mgr/server_list",
    ]).pipe(
      Effect.filterOrFail(
        (peers) => /^Status\s*:\s*Up$/m.test(peers),
        () => CheckStageError.make({ message: "Squid's Alpine origin is not up yet" }),
      ),
    ),
    { every: "100 millis", within: "30 seconds" },
  );
});

/** The first 16 hex digits of the SHA-256 of an image's layers (`DockerImage.layers`) and then `extra`. */
const layersHash = (layers: string, extra: string) =>
  Function.pipe(
    new Bun.CryptoHasher("sha256").update(layers).update(extra).digest("hex"),
    Str.slice(0, 16),
  );

const mirrorNamePrefix = `${prefix}-pkg-mirror-`;
const mirrorCachePrefix = `${prefix}-pkg-cache-`;

/** The names of the label's containers (all, stopped too) or volumes that start with `start`, without it. */
const labelled = (kind: "container" | "volume", start: string) =>
  Effect.map(
    Process.run(
      "docker",
      kind === "container"
        ? ["container", "ls", "--all", "--filter", `label=${label}`, "--format", "{{.Names}}"]
        : ["volume", "ls", "--filter", `label=${label}`, "--format", "{{.Name}}"],
    ),
    (listed) =>
      Arr.map(
        Arr.filter(Str.split(Str.trim(listed), "\n"), Str.startsWith(start)),
        Str.slice(start.length),
      ),
  );

/** The mirror's resources for the content hash `hash`: container and network share the name. */
const mirrorNames = (hash: string) => ({
  name: `${mirrorNamePrefix}${hash}`,
  cacheVolume: `${mirrorCachePrefix}${hash}`,
});

const mirrorLock = Effect.fnUntraced(function* (hash: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lockDirectory = path.join(os.tmpdir(), "iae-build-locks");
  yield* fs.makeDirectory(lockDirectory, { recursive: true });
  return path.join(lockDirectory, `check-pkg-mirror-${hash}.lock`);
});

// Leaves the mirror alone while any other container is on its network (a stage still uses it), or when its network
// can't be read. Docker refuses to remove a volume a container uses; that one stays.
const removeMirrorScript = `set -eu
name=$1; vol=$2
attached=$(docker network inspect --format '{{range .Containers}}{{.Name}} {{end}}' "$name") || exit 0
for container in $attached; do
  [ "$container" = "$name" ] || exit 0
done
docker rm --force --volumes "$name" >/dev/null 2>&1 || true
docker network rm "$name" >/dev/null 2>&1 || true
docker volume rm "$vol" >/dev/null 2>&1 || true`;

/**
 * The mirrors a `check-pkg-mirror` image ran, removed when that image's tag is pruned: the one of its key, and those
 * it ran under earlier run options, which are in the key too, found by their image. Without an image (it is gone),
 * the one of its key.
 */
const mirrorDerived: DockerImage.Derived = {
  key: (layers) => layersHash(layers, "\0net.ipv6.conf.all.disable_ipv6=1\0oom-score-adj=1000"),
  list: Effect.map(
    Effect.all([labelled("container", mirrorNamePrefix), labelled("volume", mirrorCachePrefix)], {
      concurrency: 1,
    }),
    ([containers, volumes]) => Arr.dedupe([...containers, ...volumes]),
  ),
  remove: (key, image) =>
    Effect.gen(function* () {
      const listed =
        image === undefined
          ? ""
          : yield* Process.run("docker", [
              "container",
              "ls",
              "--all",
              "--filter",
              `label=${label}`,
              "--filter",
              `ancestor=${image}`,
              "--format",
              "{{.Names}}",
            ]);
      const ran = Arr.map(
        Arr.filter(Str.split(Str.trim(listed), "\n"), Str.startsWith(mirrorNamePrefix)),
        Str.slice(mirrorNamePrefix.length),
      );
      for (const hash of Arr.dedupe([key, ...ran])) {
        const { name, cacheVolume } = mirrorNames(hash);
        // Under the lock `ensureMirror` holds while it starts this mirror.
        const lock = yield* mirrorLock(hash);
        yield* Process.run("flock", [
          lock,
          "sh",
          "-ec",
          removeMirrorScript,
          "_",
          name,
          cacheVolume,
        ]);
      }
    }),
};

/**
 * Ensures the single shared Squid caching package mirror for this image content is running and accepting
 * connections on both 3128 (forward proxy for apt) and 3129 (Alpine apk accelerator). One container per image hash
 * owns its bounded cache volume so parallel workers and checkouts share cached packages without racing on Squid's
 * `cache_dir` / `swap.state`.
 */
export const ensureMirror = Effect.fn("Check.ensureMirror")(
  function* () {
    const image = yield* DockerImage.buildOnce({
      name: "check-pkg-mirror",
      directory: mirrorImageDirectory,
      derived: mirrorDerived,
    });
    const imageLayers = yield* DockerImage.layers(image);
    const hash = mirrorDerived.key(imageLayers);
    const { name, cacheVolume } = mirrorNames(hash);
    const network = name;
    const lock = yield* mirrorLock(hash);
    yield* Process.run("flock", [
      lock,
      "sh",
      "-ec",
      ensureMirrorScript,
      "_",
      name,
      network,
      cacheVolume,
      image,
      label,
    ]);

    const address = yield* addressOn(name, network);
    yield* waitForMirror(name, address);

    return { name, network, address, cacheVolume } satisfies PackageMirror;
  },
  Effect.mapError((cause) =>
    Schema.is(CheckStageError)(cause)
      ? cause
      : CheckStageError.make({ message: `package mirror: ${cause.message}` }),
  ),
);

/** What the build and the stage's containers share: QEMU's device, and public resolvers only (this computer's
 * resolver and search domain are the lab's). Removed at once: nothing in them is kept. When memory runs out, the
 * kernel kills a VM before anything of the desktop's. */
const machine = {
  devices: [{ hostPath: "/dev/kvm", containerPath: "/dev/kvm" }],
  dns: ["1.1.1.1", "9.9.9.9"],
  dnsSearch: ["."],
  stopTimeout: 0,
  oomScoreAdjustment: 1000,
} satisfies Partial<Docker.ContainerProps>;

/**
 * At most this many stages run at once, counting every checkout on this computer, so their VMs' CPUs (4 each,
 * images/check-pve) fit its own. A VM starved of CPU holds Proxmox VE's storage lock for seconds per volume, and a
 * guest create waiting on that lock gives up after 10 s.
 */
const stageSlots = Math.max(1, Math.floor(os.availableParallelism() / 4));

/**
 * Waits for the first free slot lock of those given, prints `held`, and holds it until its stdin closes. While it waits
 * it reads stdin too, so it exits once the run that started it is gone. A slot lock it cannot open or take ends it
 * (75 is `flock`'s answer for one another process holds).
 */
const holdSlotScript = `while :; do
  for f in "$@"; do
    exec 9>>"$f" || exit 1
    flock -n -E 75 9
    case $? in 0) echo held; exec cat >/dev/null ;; 75) ;; *) exit 1 ;; esac
  done
  exec 9>&-
  read -r -t 0.25 _
  [ $? -gt 128 ] || exit 1
done`;

/** Holds one of the `stageSlots` stage slots for the enclosing scope, waiting for one to come free. */
const stageSlot = Effect.fn("Check.stageSlot")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const locks = path.join(os.tmpdir(), "iae-build-locks");
  yield* fs.makeDirectory(locks, { recursive: true });
  const files = Array.from({ length: stageSlots }, (_, i) =>
    path.join(locks, `check-stage-slot-${i}.lock`),
  );
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const since = performance.now();
  const child = yield* spawner.spawn(
    ChildProcess.make("bash", ["-c", holdSlotScript, "_", ...files], {
      stdin: Stream.never,
      stdout: "pipe",
      stderr: "pipe",
    }),
  );
  const first = yield* child.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead);
  if (!Option.contains(first, "held")) {
    const stderr = yield* child.stderr.pipe(Stream.decodeText(), Stream.mkString);
    const exitCode = yield* child.exitCode;
    return yield* CheckStageError.make({
      message: `taking a stage slot failed (exit ${exitCode}): ${Str.trim(stderr) || "no output"}`,
    });
  }
  yield* Effect.logInfo(`check stage: slot after ${seconds(since)}`);
  return undefined;
});

/** Container names for the stage `name`: unique per checkout and stage. */
const containerPrefix = (name: string) =>
  Effect.map(
    FixtureStack.worktree,
    (worktree) => `${prefix}-${worktree}-${hex(Hash.string(name))}`,
  );

const seconds = (since: number) => `${((performance.now() - since) / 1000).toFixed(1)} s`;

/**
 * The install and memory snapshot of a check-pve image, in a volume per image content. Not the image ID: each build
 * gets a new one even when every layer is cached. The layers change with the Dockerfile, the scripts, the ISO pin, and
 * packages installed again. An unused image's volume goes when its tag is pruned, unless a container still uses it:
 * Docker refuses that.
 */
const snapshotPrefix = `${prefix}-pve-`;

const snapshotDerived: DockerImage.Derived = {
  key: (layers) => `${snapshotPrefix}${layersHash(layers, "")}`,
  list: Effect.map(
    labelled("volume", snapshotPrefix),
    Arr.map((hash) => `${snapshotPrefix}${hash}`),
  ),
  remove: (volume) => Effect.asVoid(Process.exec("docker", ["volume", "rm", volume])),
};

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
      derived: snapshotDerived,
    });
    const imageLayers = yield* DockerImage.layers(image);
    const cacheVolume = snapshotDerived.key(imageLayers);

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

/** First usable host IPv4 address after Docker's `.+1` gateway in a `/27` stage subnet. */
const stageAddressIn = (subnet: string): Effect.Effect<string, CheckStageError> => {
  const match = /^(\d+)\.(\d+)\.(\d+)\.(\d+)\/\d+$/.exec(subnet);
  if (match === null) {
    return Effect.fail(CheckStageError.make({ message: `unexpected stage subnet: ${subnet}` }));
  }
  const [, a, b, c, d] = match;
  return Effect.succeed(`${a}.${b}.${c}.${Number(d) + 2}`);
};

/**
 * Brings the check stage up for the enclosing scope as the fixture stack `name` (test/fixtures/Stack.ts): resumes the
 * cached snapshot in a new container, steps its clock to host UTC, and verifies the API answers the stage's token.
 * Closing the scope removes the container and its overlay; after a killed run, the next run of the same name does.
 * Stages that may run at once need names of their own.
 */
export const stage = Effect.fn("Check.stage")(function* (stageName: string) {
  const [{ image, cacheVolume }, mirror] = yield* Effect.all([prepare(stageName), ensureMirror()], {
    concurrency: "unbounded",
  });

  yield* stageSlot().pipe(
    Effect.mapError((cause) => CheckStageError.make({ message: `stage slot: ${cause.message}` })),
  );
  const since = performance.now();
  const name = yield* containerPrefix(stageName);
  const stack = yield* FixtureStack.make(`check-pve-${stageName}`, Docker.providers()).pipe(
    Effect.mapError((cause) => CheckStageError.make({ message: cause.message })),
  );
  // On a network of its own, outside Docker's address pools: QEMU hands a forwarded connection on from this computer's
  // address on it, and a guest's Docker engine takes the default pools' addresses for its own networks, so an
  // answer to an address in them would stay in the guest. Also attached to the shared package mirror's network so
  // QEMU's guestfwd reaches Squid without exposing the VM to anything else; incoming hostfwds bind only to the
  // stage's private-network IP so other runs on the mirror bridge cannot reach this stage's API, SSH, or forwards.
  yield* stack
    .deployOnSubnet((subnet) =>
      Effect.gen(function* () {
        const stageAddress = yield* stageAddressIn(subnet);
        const network = yield* Docker.Network("network", {
          name,
          internal: true,
          ipam: { config: [{ subnet }] },
        });
        return yield* Docker.Container("pve", {
          ...machine,
          name,
          image,
          command: ["resume"],
          environment: {
            CHECK_PKG_PROXY: mirror.address,
            CHECK_PVE_BIND: stageAddress,
          },
          networks: [{ name: network.name, ipv4Address: stageAddress }, { name: mirror.network }],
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

  // The API at the container's own address on its stage network, as the node's SSH and every forward: Docker's port
  // proxy resets some connections when a deploy opens dozens at once.
  const address = yield* addressOn(name, name).pipe(
    Effect.mapError((cause) => CheckStageError.make({ message: cause.message })),
  );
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
  const processes = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>();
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
  const sshArgs = (connectTimeoutSeconds: number) => [
    "-F",
    "/dev/null",
    "-i",
    nodeKey,
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "BatchMode=yes",
    "-o",
    `ConnectTimeout=${connectTimeoutSeconds}`,
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=4",
    "-o",
    `UserKnownHostsFile=${knownHosts}`,
    "-o",
    "StrictHostKeyChecking=yes",
    `root@${address}`,
  ];

  // Wait for the resumed guest to answer SSH, stop the snapshotted chronyd, and step the clock over ONE
  // established SSH session: on a cold host page cache, faulting ~1.6 GiB of `/cache/ram` takes ~10 s for one VM
  // (and >10 s with three VMs), so sampling host UTC only once the remote shell prints `READY` keeps `date -u -s`
  // within tens of milliseconds of host time (well below chrony's 1 s `makestep` threshold). SIGKILL drops chronyd
  // without waiting ~16 s for its blocked NTP-pool DNS lookup on `restrict=on`.
  const clockSyncScript = `set -e
systemctl kill --signal=KILL chrony || true
i=0
while [ "$i" -lt 100 ] && systemctl is-active --quiet chrony; do sleep 0.05; i=$((i + 1)); done
if systemctl is-active --quiet chrony; then
  echo "chrony did not stop within 5 s" >&2
  exit 1
fi
echo READY
IFS= read -r epoch
date -u -s "@$epoch" >/dev/null
systemctl reset-failed chrony || true
systemctl start chrony
`;
  yield* Effect.gen(function* () {
    const epochReady = yield* Deferred.make<Uint8Array>();
    const child = yield* spawner.spawn(
      ChildProcess.make("ssh", [...sshArgs(60), `sh -c ${quote(clockSyncScript)}`], {
        stdin: epochReady.pipe(Deferred.await, Stream.fromEffect),
        stdout: "pipe",
        stderr: "pipe",
        forceKillAfter: "2 seconds",
      }),
    );
    const [exitCode, stderr] = yield* Effect.all(
      [
        child.exitCode,
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
        child.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runForEach((line) =>
            line === "READY"
              ? Effect.gen(function* () {
                  const epoch = ((yield* Clock.currentTimeMillis) / 1000).toFixed(3);
                  yield* Deferred.succeed(epochReady, new TextEncoder().encode(`${epoch}\n`));
                })
              : Effect.void,
          ),
        ),
      ],
      { concurrency: "unbounded" },
    );
    const sawReady = yield* Deferred.isDone(epochReady);
    if (exitCode !== 0 || !sawReady) {
      return yield* CheckStageError.make({
        message: `stepping the resumed node's clock (exit ${exitCode}): ${Str.trim(stderr) || "no output"}`,
      });
    }
    return undefined;
  }).pipe(
    Effect.scoped,
    Effect.catchTag("PlatformError", (cause) =>
      Effect.fail(
        CheckStageError.make({ message: `stepping the resumed node's clock: ${cause.message}` }),
      ),
    ),
    Effect.timeoutOrElse({
      duration: Duration.seconds(90),
      orElse: () =>
        Effect.fail(
          CheckStageError.make({
            message: "stepping the resumed node's clock timed out after 90 s",
          }),
        ),
    }),
  );

  yield* HttpClient.get(`${url}/api2/json/version`, {
    headers: { authorization: `PVEAPIToken=${info.tokenId}=${info.tokenSecret}` },
  }).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.catchTag("HttpClientError", (cause) =>
      Effect.fail(CheckStageError.make({ message: `the API did not answer: ${cause.message}` })),
    ),
    Effect.timeoutOrElse({
      duration: Duration.seconds(60),
      orElse: () =>
        Effect.fail(CheckStageError.make({ message: "the API did not answer within 60 s" })),
    }),
    Effect.provideService(FetchHttpClient.RequestInit, requestInit(info)),
  );
  yield* Effect.logInfo(`check stage: ${url} answered ${seconds(since)} after resuming`);

  const forward = (to: string, toPort: number, protocol: "tcp" | "udp" = "tcp") =>
    docker(["exec", name, "check-pve", "forward", to, `${toPort}`, protocol]).pipe(
      Effect.mapBoth({
        onSuccess: (local) => `${address}:${local}`,
        onFailure: (cause) =>
          CheckStageError.make({ message: `forwarding ${to}:${toPort}: ${cause.message}` }),
      }),
      Effect.provide(processes),
    );
  const trust = Effect.fnUntraced(
    function* (ca: CertificateAuthority["Service"]) {
      const certificate = yield* ca.signHostKey({
        publicKey: info.hostKey,
        principals: [info.node, nodeAddress],
        validity: "1 day",
      });
      // The user CA by the script the owner runs once on a lab machine; the host certificate in a drop-in, which sshd
      // reads before the node's own settings: the first value of a setting wins.
      const script = `${MachineTrust.trustScript(ca.userCaPublicKey)}
cat > /etc/ssh/ssh_host_ed25519_key-cert.pub <<'EOF'
${certificate}
EOF
cat > /etc/ssh/sshd_config.d/01-infra-as-effect-check.conf <<'EOF'
HostCertificate /etc/ssh/ssh_host_ed25519_key-cert.pub
MaxSessions 64
EOF
systemctl reload ssh
# \`reload\` returns once sshd is told to; sshd then closes its listener and starts again, and QEMU resets a connection
# made meanwhile. Done once sshd serves the new certificate.
certificate=$(cut -d' ' -f2 /etc/ssh/ssh_host_ed25519_key-cert.pub)
i=0
until ssh-keyscan -c -t ed25519 127.0.0.1 2>/dev/null | grep -qF "$certificate"; do
  [ "$i" -lt 300 ] || { echo 'sshd did not serve the new host certificate within 30 s' >&2; exit 1; }
  sleep 0.1
  i=$((i + 1))
done
`;
      yield* Process.run("ssh", [...sshArgs(30), "sh -s"], { stdin: script });
      return {
        knownHosts: `@cert-authority ${info.node},${nodeAddress},10.0.2.* ${ca.hostCaPublicKey}`,
        aliases: { [info.node]: { hostName: address, port: 22 } },
        jump: info.node,
      };
    },
    Effect.mapError((cause) =>
      CheckStageError.make({ message: `trusting the run's CA on the node: ${cause.message}` }),
    ),
    Effect.timeoutOrElse({
      duration: Duration.seconds(60),
      orElse: () =>
        Effect.fail(
          CheckStageError.make({
            message: "trusting the run's CA on the node timed out after 60 s",
          }),
        ),
    }),
    Effect.provide(processes),
  );
  return {
    ...info,
    url,
    tokenSecret: Redacted.make(info.tokenSecret),
    nodeAddress,
    container: name,
    network: name,
    address,
    forward,
    trust,
  } satisfies CheckStage;
});
