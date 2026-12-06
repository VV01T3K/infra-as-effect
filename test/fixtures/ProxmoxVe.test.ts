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
  }),
  { timeout: 60_000 },
);

test(
  "the node reaches nothing outside the VM: a listener on this computer's Docker bridge gets no connection",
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
    // The node fetches the URL itself (Proxmox VE's "download from URL" check).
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
  }),
  { timeout: 60_000 },
);
