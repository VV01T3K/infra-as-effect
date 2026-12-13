import { expect } from "bun:test";
import * as Test from "@alchemy.run/test/Bun";
import * as Proxmox from "@distilled.cloud/proxmox";
import * as Nodes from "@distilled.cloud/proxmox/nodes";
import * as NodesStorage from "@distilled.cloud/proxmox/nodes_storage";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import * as Str from "effect/String";
import * as Process from "../../src/lib/Process.ts";
import { CertificateAuthority } from "../../src/lib/Ssh/CertificateAuthority.ts";
import { makeIdentity, SshClient } from "../../src/lib/Ssh/SshClient.ts";
import * as Check from "./ProxmoxVe.ts";

const { test, beforeAll } = Test.make({ providers: Layer.empty });

// The first run on a computer installs Proxmox VE into the shared cache, which takes minutes; later runs resume it
// in seconds. The stage is removed when the file's scope closes, after its tests.
const stage = beforeAll(Check.stage("check-stage-test"), { timeout: 60 * 60_000 });

test(
  "the stage's token lists its node and finds the Alpine template in local storage",
  Effect.gen(function* () {
    const pve = yield* stage;
    const { nodes, templates } = yield* Effect.all(
      {
        nodes: Nodes.getNodes({}),
        templates: NodesStorage.getNodesByNodeStorageByStorageContent({
          node: pve.node,
          storage: "local",
          content: "vztmpl",
        }),
      },
      { concurrency: "unbounded" },
    ).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, Check.requestInit(pve)),
      Effect.provideService(
        Proxmox.Credentials,
        Effect.succeed({
          endpoint: `${pve.url}/api2/json`,
          tokenId: Redacted.make(pve.tokenId),
          tokenSecret: pve.tokenSecret,
        }),
      ),
    );

    expect(Array.map(nodes, (node) => node.node)).toEqual([pve.node]);
    expect(pve.template).toStartWith("local:vztmpl/alpine-");
    expect(Array.map(templates, (template) => template.volid)).toContain(pve.template);

    const overlayFs = yield* Process.run("docker", [
      "exec",
      pve.container,
      "stat",
      "-f",
      "-c",
      "%T %b %S",
      "/run/check-pve/overlay.qcow2",
    ]).pipe(Effect.map(Str.trim));
    const [fsType, blocks, blockSize] = Str.split(overlayFs, " ");
    expect(fsType).toBe("tmpfs");
    expect(Number(blocks) * Number(blockSize)).toBe(4 * 1024 ** 3);
  }),
  { timeout: 60_000 },
);

test(
  "the node reaches only the allowlisted package mirror through guestfwd and never a listener on this computer",
  Effect.gen(function* () {
    const pve = yield* stage;
    const suffix = yield* Random.nextIntBetween(0, 0xffff_ffff);
    const peer = `infra-as-effect-test-peer-${suffix.toString(16)}`;
    yield* Effect.acquireRelease(
      Process.run("docker", [
        "run",
        "--detach",
        "--name",
        peer,
        "--dns-search",
        ".",
        "alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf",
        "sh",
        "-c",
        "while true; do printf 'HTTP/1.1 200 OK\\r\\nContent-Length: 7\\r\\n\\r\\nREACHED' | nc -l -p 8888; echo CONNECTED; done",
      ]),
      () => Process.run("docker", ["rm", "--force", peer]).pipe(Effect.orDie),
    );
    const inspected = yield* Process.run("docker", [
      "inspect",
      "--format",
      "{{.NetworkSettings.Networks.bridge.IPAddress}}",
      peer,
    ]);
    const address = Str.trim(inspected);

    // Direct connection from the node to the Docker bridge listener fails (`restrict=on`).
    const target = encodeURIComponent(`http://${address}:8888/probe`);
    const response = yield* HttpClient.get(
      `${pve.url}/api2/json/nodes/${pve.node}/query-url-metadata?url=${target}`,
      {
        headers: { authorization: `PVEAPIToken=${pve.tokenId}=${Redacted.value(pve.tokenSecret)}` },
      },
    ).pipe(Effect.provideService(FetchHttpClient.RequestInit, Check.requestInit(pve)));
    const body = yield* response.text;
    const logs = yield* Process.run("docker", ["logs", peer]);
    expect({ status: response.status, body, logs }).toMatchObject({ logs: "" });
    expect(response.status).not.toBe(200);

    // Inside the VM: first prove both guestfwds (3128 forward, 3129 Alpine accel) actually reach Squid,
    // then assert Squid explicitly refuses the matching listener on port 8888 (HTTP and CONNECT) and non-80 ports.
    const ca = yield* CertificateAuthority.makeLocal;
    const reach = yield* pve.trust(ca);
    const identity = yield* makeIdentity({ principals: ["root"], validity: "1 hour" }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );
    const ssh = yield* SshClient.make({ identity, user: "root", ...reach });

    const debOk = yield* ssh.run(
      pve.node,
      "curl -sS --max-time 15 -x http://10.0.2.250:3128 -D - -o /dev/null http://deb.debian.org/debian/dists/trixie/InRelease",
    );
    expect(debOk).toStartWith("HTTP/1.1 200 ");
    expect(debOk).toContain("Via: 1.1 ");

    const alpOk = yield* ssh.run(
      pve.node,
      "curl -sS --max-time 15 -D - -o /dev/null http://10.0.2.250:3129/alpine/v3.24/main/x86_64/APKINDEX.tar.gz",
    );
    expect(alpOk).toStartWith("HTTP/1.1 200 ");
    expect(alpOk).toContain("Via: 1.1 ");

    const refusedHttp = yield* ssh.run(
      pve.node,
      `curl -sS --max-time 5 -x http://10.0.2.250:3128 -D - -o /dev/null http://${address}:8888/probe`,
    );
    expect(refusedHttp).toStartWith("HTTP/1.1 403 ");
    expect(refusedHttp).toContain("X-Squid-Error: ERR_ACCESS_DENIED");

    const refusedConnect = yield* ssh.exec(
      pve.node,
      `curl -sS --max-time 5 -x http://10.0.2.250:3128 -o /dev/null https://${address}:8888/probe`,
    );
    expect(refusedConnect.exitCode).not.toBe(0);
    expect(refusedConnect.stderr).toContain("403");

    const refusedPort = yield* ssh.run(
      pve.node,
      "curl -sS --max-time 5 -x http://10.0.2.250:3128 -D - -o /dev/null http://deb.debian.org:8080/debian/dists/trixie/InRelease",
    );
    expect(refusedPort).toStartWith("HTTP/1.1 403 ");
    expect(refusedPort).toContain("X-Squid-Error: ERR_ACCESS_DENIED");

    const logsAfter = yield* Process.run("docker", ["logs", peer]);
    expect(logsAfter).toBe("");

    // Incoming QEMU hostfwds (API, SSH, and dynamic `forward`) bind only to the stage's private-network IP, never to
    // its address on the shared package-mirror bridge, so peer stages on the mirror network cannot reach them.
    const mirror = yield* Check.ensureMirror();
    const inspectedMirror = yield* Process.run("docker", [
      "inspect",
      "--format",
      `{{(index .NetworkSettings.Networks "${mirror.network}").IPAddress}}`,
      pve.container,
    ]);
    const mirrorAddress = Str.trim(inspectedMirror);
    expect(mirrorAddress).not.toBe("");
    expect(mirrorAddress).not.toBe(pve.address);

    const forwarded = yield* pve.forward(pve.nodeAddress, 22);
    const forwardedPort = Str.split(forwarded, ":")[1] ?? "";
    expect(forwardedPort).toMatch(/^\d+$/);
    const stageBanner = yield* Process.run("ssh-keyscan", [
      "-T",
      "5",
      "-t",
      "ed25519",
      "-p",
      forwardedPort,
      pve.address,
    ]);
    expect(stageBanner).toContain("ssh-ed25519 ");

    const mirrorProbe = yield* Process.exec("docker", [
      "run",
      "--rm",
      "--network",
      mirror.network,
      "--dns-search",
      ".",
      "alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf",
      "sh",
      "-c",
      // Positive control: prove `nc` works and reaches Squid on the shared mirror network before asserting that
      // the stage's hostfwds on that network are refused (otherwise a broken `nc` would look like "refused").
      `nc -z -w 2 "${mirror.address}" 3128 && nc -z -w 2 "${mirror.address}" 3129 || { echo "MIRROR_UNREACHABLE"; exit 1; }; for p in 8006 22 ${forwardedPort}; do if nc -z -w 2 "${mirrorAddress}" "$p"; then echo "OPEN:$p"; exit 1; fi; done; echo ALL_REFUSED`,
    ]);
    expect(mirrorProbe.exitCode).toBe(0);
    expect(Str.trim(mirrorProbe.stdout)).toBe("ALL_REFUSED");
  }),
  { timeout: 120_000 },
);
