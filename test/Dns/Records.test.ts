// The lab's DNS records from an inventory, without servers: what Dns.LabDns writes.
import { expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { labRecords } from "../../src/Dns/Records.ts";
import * as Inventory from "../../src/Inventory.ts";
import * as Test from "../fixtures/Harness.ts";

const { test } = Test.make({ providers: Layer.empty });

const domains = { lan: "lab.example.test", public: "example.test" };

test(
  "hosts at their addresses, a host at a name by CNAME, and every route at the proxy, sorted",
  Effect.gen(function* () {
    const records = yield* labRecords(
      Inventory.make({
        domains,
        hosts: {
          zoltan: { address: "10.20.0.10" },
          mantis: { address: "10.20.0.30" },
          far: { address: "far.example.net" },
        },
        backends: { forgejo: { host: "zoltan", port: 3000 }, shop: { host: "mantis", port: 443 } },
        routes: {
          git: { backend: "forgejo", exposure: "lan" },
          cruise: { backend: "shop", exposure: "public" },
        },
      }),
      "zoltan",
    );
    expect(records).toEqual([
      { zone: "example.test", name: "cruise", type: "A", value: "10.20.0.10" },
      { zone: "lab.example.test", name: "far", type: "CNAME", value: "far.example.net" },
      { zone: "lab.example.test", name: "git", type: "A", value: "10.20.0.10" },
      { zone: "lab.example.test", name: "mantis", type: "A", value: "10.20.0.30" },
      { zone: "lab.example.test", name: "zoltan", type: "A", value: "10.20.0.10" },
    ]);
  }),
);

test(
  "a LAN route named like a host, and a host's name that is no DNS label, fail with both problems",
  Effect.gen(function* () {
    const failed = yield* labRecords(
      Inventory.make({
        domains,
        hosts: { zoltan: { address: "10.20.0.10" }, Bad_Name: { address: "10.20.0.11" } },
        backends: { web: { host: "zoltan", port: 80 } },
        routes: { zoltan: { backend: "web", exposure: "lan" } },
      }),
      "zoltan",
    ).pipe(Effect.flip);
    expect(failed.problems).toEqual([
      { route: "hosts.Bad_Name", problem: '"Bad_Name" is not a DNS label' },
      { route: "zoltan", problem: '"zoltan" is also a host\'s name' },
    ]);
  }),
);
