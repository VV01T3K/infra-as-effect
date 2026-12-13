/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// The router component on the in-memory router (the UniFi providers' local mode): a router that has its default
// network, its own zones and two devices, taken over the way the live one is, by adoption.
import { expect } from "bun:test";
import * as Test from "@alchemy.run/test/Bun";
import { adopt } from "alchemy/AdoptPolicy";
import * as Plan from "alchemy/Plan";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as UniFi from "../../src/providers/UniFi/index.ts";
import { Router, type RouterProps } from "../../src/Router/index.ts";

const fake = UniFi.Fake.make();
const switchMac = "aa:bb:cc:00:10:00";
const gatewayMac = "aa:bb:cc:00:10:01";
fake.devices.add(switchMac, 5);
fake.devices.add(gatewayMac, 4);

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

const value = <A>(outcome: UniFi.Fake.Outcome<A>) => {
  if (!outcome.ok) throw new Error(outcome.refusal.message);
  return outcome.value;
};

const named = <A extends { readonly name: string }>(items: ReadonlyArray<A>, name: string) =>
  Arr.findFirst(items, (item) => item.name === name).pipe(Option.getOrUndefined);

const trunk = { network: "management", forward: "all" } as const;
const access = { network: "personal", forward: "native", taggedVlanMgmt: "block_all" } as const;

const props = {
  networks: {
    // The default network, renamed: adopted by its name.
    management: { name: "Default", vlan: 1, address: "10.0.0.1/24" },
    personal: {
      name: "Personal",
      vlan: 30,
      address: "10.30.0.1/24",
      dhcp: { start: "10.30.0.100", stop: "10.30.0.200", dnsServers: ["10.20.0.54"] },
      mdns: true,
    },
    infra: { name: "Infra", vlan: 20, address: "10.20.0.1/24" },
  },
  zones: { infra: { name: "Infra", networks: ["infra"] } },
  policies: {
    "internal-to-infra": {
      name: "Allow Internal to Infra",
      action: "allow",
      source: { zone: "Internal" },
      destination: { zone: "infra" },
    },
    "infra-to-api": {
      name: "Allow infra to the Proxmox API",
      action: "allow",
      protocol: "tcp",
      source: { zone: "infra", addresses: ["10.20.0.30"] },
      destination: { zone: "Internal", addresses: ["10.0.0.10"], ports: [8006] },
    },
  },
  devices: {
    switch: {
      mac: switchMac,
      ports: { 1: { name: "uplink", ...trunk }, 4: { name: "Port 4", ...access } },
    },
    gateway: {
      mac: gatewayMac,
      ports: { 2: { name: "access point", ...access, settingPreference: "manual" } },
    },
  },
  clients: {
    torus: { mac: "aa:bb:cc:00:10:10", address: "10.0.0.10", network: "management" },
    archer: {
      mac: "aa:bb:cc:00:10:11",
      name: "ArcherC6U",
      address: "10.0.0.2",
      network: "management",
    },
  },
} satisfies RouterProps<"management" | "personal" | "infra", "infra">;

test.provider(
  "takes the router over: networks, a zone, policies, switch ports and fixed addresses, then plans nothing",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const router = Router("router", props);
      const deployed = yield* stack.deploy(router.pipe(adopt(true)));

      const networks = value(fake.networks.list());
      const personal = named(networks, "Personal");
      expect(personal).toMatchObject({
        vlan: 30,
        mdns: true,
        dhcp: { dnsServers: ["10.20.0.54"] },
      });
      expect(deployed.networks["personal"]?.id).toBe(personal?.id ?? "");
      const management = named(networks, "Default");
      expect(management?.gateway).toBe("10.0.0.1");
      const infra = named(networks, "Infra");
      expect(named(value(fake.zones.list()), "Infra")?.networkIds).toEqual([infra?.id ?? ""]);
      expect(
        Arr.sort(
          Arr.map(value(fake.policies.list()), (policy) => policy.name),
          Order.String,
        ),
      ).toEqual(["Allow Internal to Infra", "Allow infra to the Proxmox API"]);

      const switchPorts = value(fake.devices.get(switchMac)).overrides;
      expect(switchPorts.get(1)).toMatchObject({
        name: "uplink",
        nativeNetworkId: management?.id,
        forward: "all",
      });
      expect(switchPorts.get(4)).toMatchObject({
        nativeNetworkId: personal?.id,
        forward: "native",
        taggedVlanMgmt: "block_all",
      });
      expect(value(fake.devices.get(gatewayMac)).overrides.get(2)).toMatchObject({
        name: "access point",
        settingPreference: "manual",
      });
      const clients = value(fake.clients.list());
      expect(named(clients, "torus")?.fixedIp).toBe("10.0.0.10");
      expect(named(clients, "ArcherC6U")?.fixedIp).toBe("10.0.0.2");

      const again = yield* stack.plan(router);
      expect(Arr.dedupe(Arr.map(Plan.describePlan(again).resources, (row) => row.action))).toEqual([
        "noop",
      ]);
      expect(Record.keys(deployed.networks)).toEqual(["management", "personal", "infra"]);
    }),
  { timeout: 30_000 },
);

test(
  "names only what is declared: a port, a zone or a client on an undeclared key doesn't compile",
  Effect.sync(() => {
    const networks = { lan: { name: "Default", vlan: 1, address: "10.0.0.1/24" } };
    // Each is a compile error: the check is the type check, not this run.
    const declared = [
      Router("ports", {
        networks,
        zones: {},
        // @ts-expect-error -- no network "guests"
        devices: { switch: { mac: switchMac, ports: { 1: { name: "x", network: "guests" } } } },
      }),
      Router("zones", {
        networks,
        // @ts-expect-error -- no network "guests"
        zones: { guests: { name: "Guests", networks: ["guests"] } },
      }),
      Router("policies", {
        networks,
        zones: { lab: { name: "Lab", networks: ["lan"] } },
        policies: {
          p: {
            name: "p",
            action: "block",
            // @ts-expect-error -- no zone "guests", and no zone of the router's own named so
            source: { zone: "guests" },
            destination: { zone: "lab" },
          },
        },
      }),
      Router("clients", {
        networks,
        zones: {},
        // @ts-expect-error -- no network "guests"
        clients: { phone: { mac: "aa:bb:cc:00:10:20", address: "10.0.0.20", network: "guests" } },
      }),
    ];
    // Written out, the zone a policy names must be declared: `zones` is required.
    const written: RouterProps<"lan", "guests"> = {
      networks,
      // @ts-expect-error -- no zone "guests" declared
      zones: {},
      policies: {
        p: {
          name: "p",
          action: "block",
          source: { zone: "guests" },
          destination: { zone: "Internal" },
        },
      },
    };
    // @ts-expect-error -- `zones` left out
    const without: RouterProps<"lan", "guests"> = { networks };
    expect([...declared, written, without]).toHaveLength(6);
  }),
);
