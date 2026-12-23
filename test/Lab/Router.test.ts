/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// The live router's settings (`Live.routerSettings`) on an in-memory router set as infra-as-script leaves the real one:
// the first deploy takes over what is there, and changes what it should and nothing else.
import { expect } from "bun:test";
import * as Test from "@alchemy.run/test/Bun";
import { adopt } from "alchemy/AdoptPolicy";
import * as Plan from "alchemy/Plan";
import { ProtectedResource } from "alchemy/RemovalPolicy";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Live from "../../src/Lab/Live.ts";
import * as UniFi from "../../src/providers/UniFi/index.ts";
import { Router } from "../../src/Router/index.ts";

const value = <A>(outcome: UniFi.Fake.Outcome<A>) => {
  if (!outcome.ok) throw new Error(outcome.refusal.message);
  return outcome.value;
};
const named = <A extends { readonly name: string }>(items: ReadonlyArray<A>, name: string) =>
  Arr.findFirst(items, (item) => item.name === name).pipe(Option.getOrThrow);

/** infra-as-script's `infra/unifi/main.tf` with its inventory, as of 2026-12-23. */
const today = () => {
  const fake = UniFi.Fake.make();
  const { networks, zones, policies, clients, devices } = fake;
  const dhcp = { leaseSeconds: 86_400, dnsServers: ["10.20.0.54", "10.20.0.55"] };
  const lab = { ...dhcp, domain: "lab.wsiwiec.com" };
  const network = { prefixLength: 24, mdns: true };
  const management = value(
    networks.update(named(value(networks.list()), "Default").id, {
      ...network,
      name: "Default",
      vlan: 1,
      gateway: "10.1.0.1",
      dhcp: {
        ...dhcp,
        start: "10.1.0.200",
        stop: "10.1.0.254",
        dnsServers: [],
        domain: "localdomain",
      },
    }),
  );
  const personal = value(
    networks.create({
      ...network,
      name: "Personal",
      vlan: 10,
      gateway: "10.0.0.1",
      dhcp: { ...lab, start: "10.0.0.6", stop: "10.0.0.254" },
    }),
  );
  const infra = value(
    networks.create({
      ...network,
      name: "Infra",
      vlan: 20,
      gateway: "10.20.0.1",
      dhcp: { ...lab, start: "10.20.0.200", stop: "10.20.0.250" },
    }),
  );

  const internal = named(value(zones.list()), "Internal").id;
  const zone = value(zones.create({ name: "Infra", networkIds: [infra.id] })).id;
  const allow = { action: "allow", allowReturnTraffic: true } as const;
  const machines = ["10.1.0.30", "10.1.0.2"];
  value(
    policies.create({
      ...allow,
      name: "Allow Internal to Infra",
      protocol: "all",
      source: { zoneId: internal, addresses: [] },
      destination: { zoneId: zone, addresses: [], ports: [] },
    }),
  );
  value(
    policies.create({
      ...allow,
      name: "Allow api_from to Proxmox API",
      protocol: "tcp",
      source: { zoneId: zone, addresses: ["10.20.0.11", "10.20.0.30", "10.20.0.31"] },
      destination: { zoneId: internal, addresses: machines, ports: [8006] },
    }),
  );
  value(
    policies.create({
      ...allow,
      name: "Allow ci_ssh_from to Proxmox SSH",
      protocol: "tcp",
      source: { zoneId: zone, addresses: ["10.20.0.31"] },
      destination: { zoneId: internal, addresses: machines, ports: [22] },
    }),
  );

  const trunk = {
    nativeNetworkId: management.id,
    forward: "all",
    taggedVlanMgmt: "auto",
    settingPreference: "auto",
  };
  const access = {
    nativeNetworkId: personal.id,
    forward: "native",
    taggedVlanMgmt: "block_all",
    settingPreference: "auto",
  };
  devices.add("58:d6:1f:5a:44:69", 5);
  devices.setOverrides(
    "58:d6:1f:5a:44:69",
    new Map([
      [1, { ...trunk, name: "uplink (UCG port 1)" }],
      [3, { ...trunk, name: "torus" }],
      [4, { ...access, name: "Port 4" }],
      [5, { ...trunk, name: "kestrel" }],
    ]),
  );
  devices.add("74:fa:29:55:44:53", 5);
  devices.setOverrides(
    "74:fa:29:55:44:53",
    new Map([
      [1, { ...trunk, name: "Flex Mini" }],
      [2, { ...access, name: "Port 2 (Archer AP)", settingPreference: "manual" }],
      [4, { ...access, name: "desk", forward: "customize", taggedVlanMgmt: "auto" }],
    ]),
  );

  const client = (name: string, mac: string, fixedIp: string, networkId: string) =>
    value(clients.create({ name, mac, fixedIp, networkId }));
  client("torus", "c4:65:16:af:f3:ea", "10.1.0.30", management.id);
  client("kestrel", "e0:51:d8:1a:12:db", "10.1.0.2", management.id);
  // Set by hand, and no business of the stack's (a made-up MAC: the real one stays out of this repo).
  client("ArcherC6U", "aa:bb:cc:00:20:00", "10.0.0.2", personal.id);
  return fake;
};

const fake = today();

const everything = () => ({
  networks: value(fake.networks.list()),
  zones: value(fake.zones.list()),
  policies: value(fake.policies.list()),
  clients: value(fake.clients.list()),
  ports: Arr.map(value(fake.devices.list()), ({ mac, overrides }) => ({
    mac,
    overrides: [...overrides],
  })),
});

const { test } = Test.make({
  providers: UniFi.providers().pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(UniFi.LocalRouterOptions, { router: fake }),
        Layer.succeed(UniFi.Credentials, Effect.die("the local providers call no router")),
      ),
    ),
  ),
  dev: true,
  sidecar: false,
});

test.provider(
  "the first deploy hands out the new DNS servers, opens the way to the backups and to interloper, and changes no more",
  (stack) =>
    Effect.gen(function* () {
      const before = everything();
      const router = Router("router", Live.routerSettings);
      yield* stack.deploy(router.pipe(adopt(true)));
      const after = everything();

      const backups = named(after.policies, "Allow backups to torus");
      const zone = named(before.zones, "Infra").id;
      const internal = named(before.zones, "Internal").id;
      expect(backups).toMatchObject({
        action: "allow",
        protocol: "tcp",
        source: { zoneId: zone, addresses: ["10.20.0.10", "10.20.0.20", "10.20.0.50"] },
        destination: { zoneId: internal, addresses: ["10.1.0.30"], ports: [22] },
      });
      expect(after).toMatchObject({
        ...before,
        networks: Arr.map(before.networks, (network) =>
          network.name === "Default"
            ? network
            : { ...network, dhcp: { ...network.dhcp, dnsServers: ["10.20.0.10", "10.20.0.20"] } },
        ),
        policies: [
          ...Arr.map(before.policies, (policy) =>
            policy.name === "Allow ci_ssh_from to Proxmox SSH"
              ? {
                  ...policy,
                  destination: {
                    ...policy.destination,
                    addresses: ["10.1.0.30", "10.1.0.2", "10.1.0.105"],
                  },
                }
              : policy,
          ),
          backups,
        ],
      });

      const again = yield* stack.plan(router);
      expect(Arr.dedupe(Arr.map(Plan.describePlan(again).resources, (row) => row.action))).toEqual([
        "noop",
      ]);

      // A deploy that would remove a network is refused, and changes nothing else either.
      const refused: unknown = yield* Effect.flip(stack.destroy());
      expect(refused).toBeInstanceOf(ProtectedResource);
      expect(everything()).toEqual(after);
    }),
  { timeout: 30_000 },
);
