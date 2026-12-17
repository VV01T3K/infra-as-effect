import { expect } from "bun:test";
import * as Test from "@alchemy.run/test/Bun";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Str from "effect/String";
import * as Process from "../../src/lib/Process.ts";
import { addressOn } from "./Docker.ts";
import * as Check from "./ProxmoxVe.ts";

const { test, beforeAll } = Test.make({ providers: Layer.empty });

const mirror = beforeAll(Check.ensureMirror(), { timeout: 120_000 });

const curl = (args: ReadonlyArray<string>) =>
  Process.run("curl", ["--fail", "--silent", "--show-error", "--max-time", "15", ...args]);

/** Fetches a URL through the mirror twice and returns the second response's headers. */
const fetchTwice = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
  yield* curl([...args, "--output", "/dev/null"]);
  return yield* curl([...args, "--output", "/dev/null", "--dump-header", "-"]);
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
      `curl -fsS --max-time 15 '${alpine}/APKINDEX.tar.gz' | tar -xzOf - APKINDEX | awk '/^P:alpine-release$/{p=1} p && /^V:/{print "alpine-release-" substr($0,3) ".apk"; exit}'`,
    ]).pipe(Effect.map(Str.trim));
    expect(apkFile).toEndWith(".apk");
    const apk = yield* fetchTwice([`${alpine}/${apkFile}`]);
    expect(apk).toContain(";hit");
  }),
  { timeout: 60_000 },
);

test(
  "a just-started mirror is ready only once it serves Alpine requests, and logs them",
  Effect.gen(function* () {
    const shared = yield* mirror;
    const image = yield* Process.run("docker", [
      "inspect",
      "--format",
      "{{.Config.Image}}",
      shared.name,
    ]).pipe(Effect.map(Str.trim));
    const suffix = yield* Random.nextIntBetween(0, 0xffff_ffff);
    const name = `infra-as-effect-test-pkg-mirror-${suffix.toString(16)}`;
    // Started like the shared mirror, with an empty cache of its own. Squid answers 502 for a moment after it listens,
    // until it has reached the Alpine origin: how long depends on DNS and the network, often too short to land in.
    yield* Effect.acquireRelease(
      Process.run("docker", [
        "run",
        "--detach",
        "--name",
        name,
        "--network",
        shared.network,
        "--sysctl",
        "net.ipv6.conf.all.disable_ipv6=1",
        "--dns",
        "1.1.1.1",
        "--dns",
        "9.9.9.9",
        "--dns-search",
        ".",
        "--volume",
        "/var/spool/squid",
        image,
      ]),
      () => Process.run("docker", ["rm", "--force", "--volumes", name]).pipe(Effect.orDie),
    );
    const address = yield* addressOn(name, shared.network);

    yield* Check.waitForMirror(name, address);
    const index = yield* HttpClient.get(
      `http://${address}:3129/alpine/v3.24/main/x86_64/APKINDEX.tar.gz`,
    );
    yield* index.arrayBuffer;
    expect(index.status).toBe(200);

    const logs = yield* Process.exec("docker", ["logs", name]);
    expect(logs.exitCode).toBe(0);
    expect(logs.stderr).not.toContain("Cannot open cache_log");
    expect(logs.stdout).toMatch(/TCP_MISS\/200 .* GET \S+\/APKINDEX\.tar\.gz .* FIRSTUP_PARENT\//);
  }),
  { timeout: 60_000 },
);

test(
  "Squid Alpine accelerator handles concurrent bursts over IPv4 without marking alpine_origin dead",
  Effect.gen(function* () {
    const { address, name } = yield* mirror;
    const indexUrl = `http://${address}:3129/alpine/v3.24/main/x86_64/APKINDEX.tar.gz`;
    const startedAt = yield* DateTime.now;
    const since = DateTime.formatIso(startedAt);

    const statuses = yield* Effect.forEach(
      Arr.range(1, 12),
      () =>
        Effect.gen(function* () {
          const response = yield* HttpClient.get(indexUrl);
          yield* response.arrayBuffer;
          return response.status;
        }),
      { concurrency: "unbounded" },
    );
    expect(statuses).toEqual(Arr.replicate(200, 12));

    // Failure assertions scoped to this burst's window, with the burst's own access lines as their positive control.
    const burst = yield* Process.exec("docker", ["logs", "--since", since, name]);
    expect(burst.exitCode).toBe(0);
    const burstLogs = `${burst.stdout}\n${burst.stderr}`;
    expect(burstLogs).toContain("TCP_MISS/200");
    expect(burstLogs).not.toContain("Connection to alpine_origin failed");
    expect(burstLogs).not.toContain("Detected DEAD Parent");
  }),
  { timeout: 60_000 },
);
