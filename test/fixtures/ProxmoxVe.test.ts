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
import * as Redacted from "effect/Redacted";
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
  }),
  { timeout: 60_000 },
);

test(
  "the API answers every one of a burst of connections, as a deploy of several guests makes",
  Effect.gen(function* () {
    const pve = yield* stage;
    const http = yield* HttpClient.HttpClient;
    const statuses = yield* Effect.forEach(
      Array.range(1, 100),
      () =>
        http.get(`${pve.url}/api2/json/version`, { headers: { connection: "close" } }).pipe(
          Effect.map((response) => response.status),
          Effect.provideService(FetchHttpClient.RequestInit, Check.requestInit(pve)),
        ),
      { concurrency: "unbounded" },
    );
    // No token was sent: answered, and refused.
    expect(Array.dedupe(statuses)).toEqual([401]);
  }),
  { timeout: 60_000 },
);

test(
  "the node reaches the package mirror through both guestfwd ports",
  Effect.gen(function* () {
    const pve = yield* stage;
    const ca = yield* CertificateAuthority.makeLocal;
    const reach = yield* pve.trust(ca);
    const identity = yield* makeIdentity({ principals: ["root"], validity: "1 hour" }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );
    const ssh = yield* SshClient.make({ identity, user: "root", ...reach });

    const apt = yield* ssh.run(
      pve.node,
      "curl -sS --max-time 15 -x http://10.0.2.250:3128 -D - -o /dev/null http://deb.debian.org/debian/dists/trixie/InRelease",
    );
    expect(apt).toStartWith("HTTP/1.1 200 ");
    expect(apt).toContain("Via: 1.1 ");

    const alpine = yield* ssh.run(
      pve.node,
      "curl -sS --max-time 15 -D - -o /dev/null http://10.0.2.250:3129/alpine/v3.24/main/x86_64/APKINDEX.tar.gz",
    );
    expect(alpine).toStartWith("HTTP/1.1 200 ");
    expect(alpine).toContain("Via: 1.1 ");
  }),
  { timeout: 120_000 },
);
