import { expect } from "bun:test";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import * as Process from "../../src/lib/Process.ts";
import { addressOn, docker } from "./Docker.ts";
import * as Test from "./Harness.ts";
import * as Check from "./ProxmoxVe.ts";
import * as FixtureStack from "./Stack.ts";

const { test, beforeAll } = Test.make({ providers: Layer.empty });

const mirror = beforeAll(Check.ensureMirror());

/** Waits as long as apt does: without the internet, the mirror's own wait for it comes first. */
const curl = (args: ReadonlyArray<string>) =>
  Process.run("curl", ["--fail", "--silent", "--show-error", "--max-time", "30", ...args]);

/** Fetches a URL through the mirror twice and returns the second response's headers. */
const fetchTwice = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
  yield* curl([...args, "--output", "/dev/null"]);
  return yield* curl([...args, "--output", "/dev/null", "--dump-header", "-"]);
});

/** Starts a mirror `name` for the scope, like the shared one but with a cache and a log of its own. */
const started = Effect.fnUntraced(function* ({
  name,
  like,
  network,
}: {
  readonly name: string;
  readonly like: string;
  readonly network: string;
}) {
  const image = yield* docker(["inspect", "--format", "{{.Config.Image}}", like]);
  yield* Effect.acquireRelease(
    docker([
      "run",
      "--detach",
      `--name=${name}`,
      `--network=${network}`,
      "--sysctl=net.ipv6.conf.all.disable_ipv6=1",
      "--dns=1.1.1.1",
      "--dns=9.9.9.9",
      "--dns-search=.",
      "--volume=/var/spool/squid",
      image,
    ]),
    () => docker(["rm", "--force", "--volumes", name]).pipe(Effect.orDie),
  );
  return yield* addressOn(name, network);
});

test(
  "the mirror caches a .deb through the apt proxy and an .apk through the Alpine accelerator",
  Effect.gen(function* () {
    const { address } = yield* mirror;
    const proxy = ["--proxy", `http://${address}:3128`];
    const pdm = "http://download.proxmox.com/debian/pdm";
    const packages = yield* curl([
      ...proxy,
      `${pdm}/dists/trixie/pdm-no-subscription/binary-amd64/Packages`,
    ]);
    const debPath = yield* Option.match(
      Arr.findFirst(Str.split(packages, "\n"), (line) => Str.startsWith("Filename: ")(line)),
      {
        onNone: () => Effect.die("no Filename in PDM's Packages index"),
        onSome: (line) => Effect.succeed(Str.slice("Filename: ".length)(line)),
      },
    );
    const deb = yield* fetchTwice([...proxy, `${pdm}/${debPath}`]);
    expect(deb).toContain(";hit");

    const alpine = `http://${address}:3129/alpine/v3.24/main/x86_64`;
    const apkFile = yield* Process.run("sh", [
      "-ec",
      `curl -fsS --max-time 30 '${alpine}/APKINDEX.tar.gz' | tar -xzOf - APKINDEX | awk '/^P:alpine-release$/{p=1} p && /^V:/{print "alpine-release-" substr($0,3) ".apk"; exit}'`,
    ]).pipe(Effect.map(Str.trim));
    expect(apkFile).toEndWith(".apk");
    const apk = yield* fetchTwice([`${alpine}/${apkFile}`]);
    expect(apk).toContain(";hit");
  }),
);

test(
  "a just-started mirror is ready only once it serves Alpine requests, and serves a burst of them without losing its origin",
  Effect.gen(function* () {
    const shared = yield* mirror;
    const name = `infra-as-effect-test-pkg-mirror-${yield* FixtureStack.worktree}`;
    // Squid answers 502 for a moment after it listens, until it has reached the Alpine origin: how long depends on DNS
    // and the network, often too short to land in.
    const address = yield* started({
      name,
      like: shared.name,
      network: shared.network,
    });
    const indexUrl = `http://${address}:3129/alpine/v3.24/main/x86_64/APKINDEX.tar.gz`;
    const fetchIndex = Effect.gen(function* () {
      const response = yield* HttpClient.get(indexUrl);
      yield* response.arrayBuffer;
      return response.status;
    });

    yield* Check.waitForMirror(name, address);
    const first = yield* fetchIndex;
    expect(first).toBe(200);
    const ready = yield* Process.exec("docker", ["logs", name]);
    expect(ready.stderr).not.toContain("Cannot open cache_log");
    expect(ready.stdout).toMatch(/TCP_MISS\/200 .* GET \S+\/APKINDEX\.tar\.gz .* FIRSTUP_PARENT\//);

    const statuses = yield* Effect.replicateEffect(fetchIndex, 12, { concurrency: "unbounded" });
    expect(statuses).toEqual(Arr.replicate(200, 12));
    // The burst's own lines, which show that its failures would be there too.
    const all = yield* Process.exec("docker", ["logs", name]);
    const burst = `${Str.slice(ready.stdout.length)(all.stdout)}\n${Str.slice(ready.stderr.length)(all.stderr)}`;
    expect(burst).toMatch(/TCP_REFRESH_\w+\/200 .* FIRSTUP_PARENT\//);
    expect(burst).not.toContain("Connection to alpine_origin failed");
    expect(burst).not.toContain("Detected DEAD Parent");
  }),
);

test(
  "without internet the mirror answers with what it has, and has no answer for the rest",
  Effect.gen(function* () {
    const shared = yield* mirror;
    const name = `infra-as-effect-test-pkg-offline-${yield* FixtureStack.worktree}`;
    yield* Effect.acquireRelease(docker(["network", "create", "--internal", name]), () =>
      docker(["network", "rm", name]).pipe(Effect.orDie),
    );
    // Reached over a network that leads nowhere else; the other one is its internet.
    const address = yield* started({ name, like: shared.name, network: name });
    yield* docker(["network", "connect", shared.network, name]);
    yield* Check.waitForMirror(name, address);

    const status = Effect.fnUntraced(function* (path: string) {
      const response = yield* HttpClient.get(`http://${address}:3129/alpine/${path}`);
      yield* response.arrayBuffer;
      return response.status;
    });
    const index = "v3.24/main/x86_64/APKINDEX.tar.gz";
    // Not among those the repository says hold for a while: its age is asked for each time.
    const release = curl([
      "--proxy",
      `http://${address}:3128`,
      "http://download.proxmox.com/debian/pdm/dists/trixie/InRelease",
    ]);
    const online = yield* release;

    yield* docker(["network", "disconnect", shared.network, name]);
    // It forgets the repositories' addresses, so it waits for those in vain.
    yield* docker(["restart", name]);
    yield* Check.waitForMirror(name, address);
    // Several at once, as when tests ask for the same file: each has an answer of its own.
    const [kept, offline] = yield* Effect.all(
      [status(index), Effect.replicateEffect(release, 4, { concurrency: "unbounded" })],
      { concurrency: "unbounded" },
    );
    expect(kept).toBe(200);
    expect(offline).toEqual(Arr.replicate(online, 4));
    const neverAsked = yield* status("v3.24/main/x86/APKINDEX.tar.gz");
    expect(neverAsked).toBeGreaterThanOrEqual(500);
  }).pipe(Effect.scoped),
);
