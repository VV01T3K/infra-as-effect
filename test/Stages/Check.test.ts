import { expect } from "bun:test";
import * as Test from "@alchemy.run/test/Bun";
import * as Proxmox from "@distilled.cloud/proxmox";
import * as Nodes from "@distilled.cloud/proxmox/nodes";
import * as NodesStorage from "@distilled.cloud/proxmox/nodes_storage";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Check from "../../src/Stages/Check.ts";

const { test, beforeAll } = Test.make({ providers: Layer.empty });

// The first run on a computer installs Proxmox VE into the shared cache, which takes minutes; later runs resume it
// in seconds. The stage is removed when the file's scope closes, after its tests.
const stage = beforeAll(Check.stage(), { timeout: 60 * 60_000 });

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
);
