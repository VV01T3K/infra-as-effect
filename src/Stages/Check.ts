// The check stage: a real Proxmox VE API on this computer. Proxmox VE is installed once into a cached Docker volume
// (images/check-pve); every run resumes its memory snapshot on a throwaway overlay in a container of its own, and
// removes that container on release. Nothing in it reaches the lab: the VM and its container resolve names with
// public DNS, never this computer's resolver and search domain (the lab's), and nothing configures ACME.
import { fileURLToPath } from "node:url";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Hash from "effect/Hash";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import * as Owner from "../Owner.ts";
import * as Process from "../Process.ts";

/** The ISO infra-as-script's `inventory/hosts.yml` pins (`proxmox_iso`); keep the two the same. */
export const proxmoxIso = {
  file: "proxmox-ve_9.3-1.iso",
  sha256: "cc4fc97b9ac3a5712ad5b665195753571923a18e11f5c2ebb113fdc29a50bd36",
} as const;

/** A running check stage. */
export interface CheckStage {
  /** The API's origin, `https://127.0.0.1:<port>`. */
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
});

const imageDirectory = fileURLToPath(new URL("../../images/check-pve", import.meta.url));
const prefix = "infra-as-effect-check";
/** On every container and volume the stage makes, to find (and prune) them: old caches are left behind. */
const label = prefix;
/** Shared by every run and worktree: downloaded ISOs, named by their SHA-256. */
const isoVolume = `${prefix}-iso`;
/** The same for every run in one worktree, different between worktrees. */
const worktreeId = (Hash.string(imageDirectory) >>> 0).toString(16);
/** Public resolvers only: this computer's resolver and search domain are the lab's. */
const dnsFlags = ["--dns", "1.1.1.1", "--dns", "9.9.9.9", "--dns-search", "."];

const seconds = (since: number) => `${((performance.now() - since) / 1000).toFixed(1)} s`;

const docker = (args: ReadonlyArray<string>) =>
  Process.run("docker", args).pipe(Effect.map(Str.trim));

/**
 * Makes sure the image's cache volume holds a complete install and memory snapshot: the first run on a computer
 * builds it (minutes), later runs find it at once, and concurrent runs wait for the one building it (`check-pve
 * build` holds a lock in the volume). Returns the image and its cache volume.
 */
const prepare = Effect.fn("Check.prepare")(
  function* (runId: string) {
    const since = performance.now();
    const image = yield* docker([
      "build",
      "--quiet",
      "--build-arg",
      `PVE_ISO_FILE=${proxmoxIso.file}`,
      "--build-arg",
      `PVE_ISO_SHA256=${proxmoxIso.sha256}`,
      imageDirectory,
    ]);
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
    yield* docker(["volume", "create", "--label", label, cacheVolume]);
    yield* docker(["volume", "create", "--label", label, isoVolume]);

    // Created first, so the scope alone removes it; started attached, so the build's progress shows.
    const name = `${prefix}-build-${worktreeId}-${runId}`;
    yield* Effect.acquireRelease(
      docker([
        "create",
        "--name",
        name,
        "--label",
        label,
        "--label",
        `${Owner.label}=${yield* Owner.labelValue}`,
        "--device",
        "/dev/kvm",
        ...dnsFlags,
        "--volume",
        `${cacheVolume}:/cache`,
        "--volume",
        `${isoVolume}:/iso`,
        image,
        "build",
      ]),
      () => docker(["rm", "--force", name]).pipe(Effect.orDie),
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
  Effect.catchTag("PlatformError", (cause) =>
    Effect.fail(CheckStageError.make({ message: `could not run docker: ${cause.message}` })),
  ),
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
    // The certificate names pve.check.invalid, not 127.0.0.1: the fingerprint stands in for the name.
    checkServerIdentity: (_host, certificate) =>
      certificate.fingerprint256 === stage.fingerprint
        ? undefined
        : new Error(`certificate ${certificate.fingerprint256} is not ${stage.fingerprint}`),
  },
});

/**
 * Brings the check stage up for the enclosing scope: resumes the cached snapshot in a new container and waits until
 * the API answers the stage's token. Closing the scope removes the container and its overlay.
 */
export const stage = Effect.fn("Check.stage")(function* () {
  const runId = (yield* Random.nextIntBetween(0, 0xffff_ffff)).toString(16);
  // What killed runs left: their finalizers never ran.
  yield* Owner.sweep.pipe(
    Effect.mapError((cause) =>
      CheckStageError.make({ message: `could not remove what killed runs left: ${cause.message}` }),
    ),
  );
  const { image, cacheVolume } = yield* prepare(runId);

  const since = performance.now();
  const name = `${prefix}-${worktreeId}-${runId}`;
  // Created first, so the scope alone removes it.
  yield* Effect.acquireRelease(
    docker([
      "create",
      "--name",
      name,
      "--label",
      label,
      "--label",
      `${Owner.label}=${yield* Owner.labelValue}`,
      "--device",
      "/dev/kvm",
      ...dnsFlags,
      "--volume",
      `${cacheVolume}:/cache:ro`,
      "--publish",
      "127.0.0.1::8006",
      image,
      "resume",
    ]),
    () => docker(["rm", "--force", name]).pipe(Effect.orDie),
  );
  yield* docker(["start", name]);

  const info = yield* docker(["exec", name, "cat", "/cache/info.json"]).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Info))),
    Effect.catchTag("SchemaError", (cause) =>
      Effect.fail(CheckStageError.make({ message: `unreadable stage info: ${cause.message}` })),
    ),
  );
  const port = yield* docker([
    "inspect",
    "--format",
    '{{(index (index .NetworkSettings.Ports "8006/tcp") 0).HostPort}}',
    name,
  ]);
  const url = `https://127.0.0.1:${port}`;

  // QEMU accepts connections while the snapshot loads and they stall, so the API is asked only once `check-pve
  // resume` says the VM runs. The snapshot was taken with the API answering, so it answers at once.
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const resumed = yield* spawner
    .streamLines(ChildProcess.make("docker", ["logs", "--follow", name]))
    .pipe(
      Stream.takeUntil((line) => line === "CHECK-PVE-RESUMED"),
      Stream.runLast,
      Effect.map(Option.contains("CHECK-PVE-RESUMED")),
      Effect.timeoutOrElse({ duration: Duration.minutes(2), orElse: () => Effect.succeed(false) }),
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
  return { ...info, url, tokenSecret: Redacted.make(info.tokenSecret) } satisfies CheckStage;
});
