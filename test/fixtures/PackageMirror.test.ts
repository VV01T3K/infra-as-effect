import { expect } from "bun:test";
import * as net from "node:net";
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

/**
 * Sends a raw HTTP/1.1 request over TCP and returns `{ headers, body }`.
 * When `stopAtHeaders` is false (default), drains the full response body so Squid commits cacheable objects.
 */
const rawRequest = (host: string, port: number, request: string, stopAtHeaders = false) =>
  Effect.callback<{ readonly headers: string; readonly body: string }>((resume) => {
    const socket = net.connect(port, host, () => {
      socket.write(request);
    });
    const chunks: Array<Buffer> = [];
    let settled = false;
    const finish = (headers: string, body: string) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resume(Effect.succeed({ headers, body }));
    };
    socket.setTimeout(15_000, () => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resume(Effect.die("timeout waiting for proxy response"));
    });
    socket.on("data", (chunk) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      if (stopAtHeaders) {
        const text = Buffer.concat(chunks).toString("utf8");
        const split = Str.indexOf("\r\n\r\n")(text);
        if (Option.isSome(split)) finish(Str.slice(0, split.value)(text), "");
      }
    });
    socket.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const split = Str.indexOf("\r\n\r\n")(text);
      if (Option.isSome(split)) {
        finish(Str.slice(0, split.value)(text), Str.slice(split.value + 4)(text));
      } else {
        finish(text, "");
      }
    });
    socket.on("error", (cause) => {
      if (settled) return;
      settled = true;
      resume(Effect.die(cause));
    });
  });

test(
  "Squid forward proxy caches .deb archives, never caches InRelease indices, and enforces host/port/method/IP ACLs",
  Effect.gen(function* () {
    const { address } = yield* mirror;

    // Mutable repository metadata (InRelease) is fetched cleanly and is NOT cached (second fetch is not a hit),
    // including when a query string ends in `.deb`.
    const inReleaseReq =
      "GET http://deb.debian.org/debian/dists/trixie/InRelease HTTP/1.1\r\nHost: deb.debian.org\r\nConnection: close\r\n\r\n";
    const rel1 = yield* rawRequest(address, 3128, inReleaseReq);
    expect(rel1.headers).toStartWith("HTTP/1.1 200 ");
    const rel2 = yield* rawRequest(address, 3128, inReleaseReq);
    expect(rel2.headers).toStartWith("HTTP/1.1 200 ");
    expect(rel2.headers).not.toContain(";hit");

    const querySpoofReq =
      "GET http://deb.debian.org/debian/dists/trixie/InRelease?x=.deb HTTP/1.1\r\nHost: deb.debian.org\r\nConnection: close\r\n\r\n";
    const spoof1 = yield* rawRequest(address, 3128, querySpoofReq);
    expect(spoof1.headers).toStartWith("HTTP/1.1 200 ");
    const spoof2 = yield* rawRequest(address, 3128, querySpoofReq);
    expect(spoof2.headers).toStartWith("HTTP/1.1 200 ");
    expect(spoof2.headers).not.toContain(";hit");

    // Pick a real .deb archive from Proxmox's PDM Packages index; first fetch populates cache, second is a HIT.
    const packages = yield* rawRequest(
      address,
      3128,
      "GET http://download.proxmox.com/debian/pdm/dists/trixie/pdm-no-subscription/binary-amd64/Packages HTTP/1.1\r\nHost: download.proxmox.com\r\nConnection: close\r\n\r\n",
    );
    expect(packages.headers).toStartWith("HTTP/1.1 200 ");
    const filenameLine = Arr.findFirst(
      Str.split(packages.body, "\n"),
      (line) => Str.startsWith("Filename: ")(line) && Str.endsWith(".deb")(line),
    );
    const debPath = yield* Option.match(filenameLine, {
      onNone: () => Effect.die("no .deb Filename found in PDM Packages index"),
      onSome: (line) => Effect.succeed(Str.slice("Filename: ".length)(line)),
    });
    const debReq = `GET http://download.proxmox.com/debian/pdm/${debPath} HTTP/1.1\r\nHost: download.proxmox.com\r\nConnection: close\r\n\r\n`;
    const deb1 = yield* rawRequest(address, 3128, debReq);
    expect(deb1.headers).toStartWith("HTTP/1.1 200 ");
    const deb2 = yield* rawRequest(address, 3128, debReq);
    expect(deb2.headers).toStartWith("HTTP/1.1 200 ");
    expect(deb2.headers).toContain(";hit");

    // Non-allowlisted HTTP host is refused with 403.
    const blockedHost = yield* rawRequest(
      address,
      3128,
      "GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n",
    );
    expect(blockedHost.headers).toStartWith("HTTP/1.1 403 ");
    expect(blockedHost.headers).toContain("X-Squid-Error: ERR_ACCESS_DENIED");

    // Numeric IP destination is refused with 403 (`dstdomain -n` disables reverse DNS matching).
    const blockedIp = yield* rawRequest(
      address,
      3128,
      "GET http://151.101.2.132/debian/dists/trixie/InRelease HTTP/1.1\r\nHost: 151.101.2.132\r\nConnection: close\r\n\r\n",
    );
    expect(blockedIp.headers).toStartWith("HTTP/1.1 403 ");
    expect(blockedIp.headers).toContain("X-Squid-Error: ERR_ACCESS_DENIED");

    // Allowlisted HTTP host on a non-80 port is refused with 403.
    const blockedPort = yield* rawRequest(
      address,
      3128,
      "GET http://deb.debian.org:8080/debian/dists/trixie/InRelease HTTP/1.1\r\nHost: deb.debian.org:8080\r\nConnection: close\r\n\r\n",
    );
    expect(blockedPort.headers).toStartWith("HTTP/1.1 403 ");

    // Non-HTTP scheme to an allowlisted host on port 80 is refused with 403 (`proto HTTP` required).
    const blockedScheme = yield* rawRequest(
      address,
      3128,
      "GET ftp://deb.debian.org:80/debian/dists/trixie/InRelease HTTP/1.1\r\nHost: deb.debian.org\r\nConnection: close\r\n\r\n",
    );
    expect(blockedScheme.headers).toStartWith("HTTP/1.1 403 ");
    expect(blockedScheme.headers).toContain("X-Squid-Error: ERR_ACCESS_DENIED");

    // Non-GET/HEAD method is refused with 403.
    const blockedMethod = yield* rawRequest(
      address,
      3128,
      "POST http://deb.debian.org/debian/dists/trixie/InRelease HTTP/1.1\r\nHost: deb.debian.org\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    );
    expect(blockedMethod.headers).toStartWith("HTTP/1.1 403 ");

    // CONNECT is allowed only to pkgs.tailscale.com:443.
    const blockedConnect = yield* rawRequest(
      address,
      3128,
      "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n",
      true,
    );
    expect(blockedConnect.headers).toStartWith("HTTP/1.1 403 ");
    const blockedConnectPort = yield* rawRequest(
      address,
      3128,
      "CONNECT pkgs.tailscale.com:8443 HTTP/1.1\r\nHost: pkgs.tailscale.com:8443\r\n\r\n",
      true,
    );
    expect(blockedConnectPort.headers).toStartWith("HTTP/1.1 403 ");
    const allowedConnect = yield* rawRequest(
      address,
      3128,
      "CONNECT pkgs.tailscale.com:443 HTTP/1.1\r\nHost: pkgs.tailscale.com:443\r\n\r\n",
      true,
    );
    expect(allowedConnect.headers).toStartWith("HTTP/1.1 200 ");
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
  "Squid Alpine accelerator caches .apk archives, never caches APKINDEX.tar.gz, and refuses non-GET/HEAD methods",
  Effect.gen(function* () {
    const { address } = yield* mirror;
    const base = `http://${address}:3129/alpine/v3.24/main/x86_64`;
    const indexUrl = `${base}/APKINDEX.tar.gz`;

    // APKINDEX.tar.gz is mutable metadata and is NOT cached (second fetch is not a hit).
    const idx1 = yield* HttpClient.get(indexUrl);
    expect(idx1.status).toBe(200);
    yield* idx1.arrayBuffer;
    const idx2 = yield* HttpClient.get(indexUrl);
    expect(idx2.status).toBe(200);
    yield* idx2.arrayBuffer;
    expect(idx2.headers["cache-status"] ?? "").not.toContain(";hit");

    // Pick a real .apk archive (alpine-release) from APKINDEX; first fetch populates cache, second is a HIT.
    const apkFile = yield* Process.run("sh", [
      "-ec",
      `curl -fsS --max-time 15 '${indexUrl}' | tar -xzOf - APKINDEX | awk '/^P:alpine-release$/{p=1} p && /^V:/{print "alpine-release-" substr($0,3) ".apk"; exit}'`,
    ]).pipe(Effect.map(Str.trim));
    expect(apkFile).toEndWith(".apk");
    const apkUrl = `${base}/${apkFile}`;
    const apk1 = yield* HttpClient.get(apkUrl);
    expect(apk1.status).toBe(200);
    yield* apk1.arrayBuffer;
    const apk2 = yield* HttpClient.get(apkUrl);
    expect(apk2.status).toBe(200);
    yield* apk2.arrayBuffer;
    expect(apk2.headers["cache-status"] ?? "").toContain(";hit");

    const post = yield* HttpClient.post(indexUrl);
    expect(post.status).toBe(403);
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
