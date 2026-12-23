// The switch-over's comparison of the old DNS with the new (migration/Dns.ts; deleted with it), on a server set up as
// infra-as-script sets its own up: the cluster's domain is the lab's, so its nodes' records are in the lab's zone.
import { expect } from "bun:test";
import * as Test from "@alchemy.run/test/Bun";
import * as Arr from "effect/Array";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import { compareDns, newDns, retired } from "../../migration/Dns.ts";
import { Credentials } from "../../src/providers/Technitium/index.ts";
import * as Nodes from "../providers/Technitium/nodes.ts";

const password = `test-${SecureRandom.uuidV4Unsafe()}`;
const { test, beforeAll } = Test.make({ providers: Layer.empty });

const lan = "lab.wsiwiec.com";
const list = "http://192.0.2.1/list.txt";

const fixture = beforeAll(
  Effect.gen(function* () {
    const nodes = yield* Nodes.make("migration", password);
    const node = yield* nodes.start("zoltan");
    const api = (endpoint: string, params: Readonly<Record<string, string>>) =>
      nodes.api(node, endpoint, params);
    const add = (zone: string, name: string, record: Readonly<Record<string, string>>) =>
      api("zones/records/add", { zone, domain: `${name}.${zone}`, ...record });
    yield* api("admin/cluster/init", { clusterDomain: lan, primaryNodeIpAddresses: node.address });
    yield* api("zones/create", {
      zone: "example.test",
      type: "Forwarder",
      catalog: `cluster-catalog.${lan}`,
      initializeForwarder: "true",
      forwarder: "this-server",
    });
    yield* add(lan, "git", { type: "A", ipAddress: "192.0.2.10" });
    yield* add(lan, "nas", { type: "A", ipAddress: "192.0.2.40" });
    yield* add(lan, "arcane", { type: "A", ipAddress: "192.0.2.10" });
    yield* add(lan, "*", { type: "A", ipAddress: "192.0.2.10" });
    yield* add(lan, "printer", { type: "TXT", text: "by hand" });
    yield* add("example.test", "shop", { type: "CNAME", cname: "elsewhere.test" });
    yield* api("allowed/add", { domain: "errors.example.test" });
    yield* api("allowed/add", { domain: "deep.by.hand.test" });
    yield* api("blocked/add", { domain: "ads.test" });
    yield* api("settings/set", { blockListUrls: `${list},http://192.0.2.1/old.txt` });
    return { nodes, node };
  }),
  { timeout: 120_000 },
);

test(
  "lists what the new DNS won't have, and leaves out what it has and what the server makes itself",
  Effect.gen(function* () {
    const { nodes, node } = yield* fixture;
    const compared = yield* compareDns(node.url, {
      records: [
        { zone: lan, name: "git", type: "A", value: "192.0.2.10" },
        { zone: lan, name: "zoltan", type: "A", value: node.address },
        { zone: lan, name: "nas", type: "A", value: "192.0.2.41" },
      ],
      blocklists: [list],
      allowed: ["errors.example.test"],
    }).pipe(
      Effect.provideService(
        Credentials,
        Effect.succeed({ username: Nodes.username, password: Redacted.make(password) }),
      ),
      Effect.provideService(FetchHttpClient.RequestInit, Nodes.requestInit(nodes.ca)),
    );
    expect(Arr.sort(compared.expected, Order.String)).toEqual([
      `*.${lan} A 192.0.2.10 (${retired[`*.${lan}`]})`,
      `arcane.${lan} A 192.0.2.10 (Arcane is retired)`,
    ]);
    expect(Arr.sort(compared.unexpected, Order.String)).toEqual([
      "allowed: deep.by.hand.test",
      "blocked: ads.test",
      "blocklist: http://192.0.2.1/old.txt",
      `nas.${lan} A 192.0.2.40 (becomes A 192.0.2.41)`,
      `printer.${lan} TXT {"text":"by hand","splitText":false,"characterStrings":["by hand"],"characterStringsBase64":["YnkgaGFuZA=="]}`,
      "shop.example.test CNAME elsewhere.test",
    ]);
  }),
  { timeout: 60_000 },
);

test(
  "no retired name is one of the new lab's",
  Effect.gen(function* () {
    const { records } = yield* newDns;
    const names = Arr.map(records, ({ name, zone }) => `${name}.${zone}`);
    expect(names).toContain(`git.${lan}`);
    expect(Arr.intersection(names, Record.keys(retired))).toEqual([]);
  }),
);
