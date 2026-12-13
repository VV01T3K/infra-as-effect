/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// The UniFi tests, shared by the local and the live providers. The tests share one router, so each uses VLANs, names
// and MAC addresses of its own.
import { expect } from "bun:test";
import type * as Test from "@alchemy.run/test/Bun";
import { adopt, OwnedBySomeoneElse } from "alchemy/AdoptPolicy";
import { DestroyError } from "alchemy/Apply";
import * as Output from "alchemy/Output";
import * as Plan from "alchemy/Plan";
import { renamedFrom } from "alchemy/Rename";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as UniFi from "../../../src/providers/UniFi/index.ts";
import type { ClientSpec, NetworkSpec } from "../../../src/providers/UniFi/Router.ts";
import type { RefusingRouter } from "./Refusing.ts";

type Harness = ReturnType<typeof Test.make>;

/** Every planned action, by logical id. */
const actions = (plan: Plan.Plan) =>
  Record.fromEntries(
    Arr.map(Plan.describePlan(plan).resources, (row) => [row.logicalId, row.action] as const),
  );

const unchanged = (plan: Plan.Plan) => Arr.dedupe(Record.values(actions(plan)));

class Refused extends Schema.TaggedError<Refused, { readonly brand: unique symbol }>()("Refused", {
  reason: Schema.String,
}) {}

/** What the in-memory router answered; a refusal fails the test. */
const value = <A>(outcome: UniFi.Fake.Outcome<A>) => {
  if (!outcome.ok) throw Refused.make({ reason: outcome.refusal.message });
  return outcome.value;
};

const networkNamed = (fake: UniFi.Fake.FakeRouter, name: string) =>
  Arr.findFirst(value(fake.networks.list()), (network) => network.name === name).pipe(
    Option.getOrUndefined,
  );

const zoneNamed = (fake: UniFi.Fake.FakeRouter, name: string) =>
  Arr.findFirst(value(fake.zones.list()), (zone) => zone.name === name).pipe(Option.getOrUndefined);

const clientWith = (fake: UniFi.Fake.FakeRouter, mac: string) =>
  Arr.findFirst(value(fake.clients.list()), (client) => client.mac === mac).pipe(
    Option.getOrUndefined,
  );

const network = (name: string, vlan: number): NetworkSpec => ({
  name,
  vlan,
  gateway: `10.${vlan}.0.1`,
  prefixLength: 24,
  dhcp: undefined,
  mdns: false,
});

const client = (mac: string, name: string): ClientSpec => ({
  mac,
  name,
  fixedIp: undefined,
  networkId: undefined,
});

/** A network with DHCP in a zone of its own, two policies, and a fixed address. */
const lab = (options: { readonly dhcpStop?: string } = {}) =>
  Effect.gen(function* () {
    const infra = yield* UniFi.Network("infra", {
      name: "Infra",
      vlan: 20,
      address: "10.20.0.1/24",
      dhcp: {
        start: "10.20.0.200",
        stop: options.dhcpStop ?? "10.20.0.250",
        dnsServers: ["10.20.0.54", "10.20.0.55"],
        domain: "lab.example.test",
      },
      mdns: true,
    });
    const zone = yield* UniFi.FirewallZone("infra-zone", {
      name: "Infra",
      networks: [infra.name],
    });
    yield* UniFi.FirewallPolicy("internal-to-infra", {
      name: "Allow Internal to Infra",
      action: "allow",
      source: { zone: "Internal" },
      destination: { zone: zone.name },
    });
    yield* UniFi.FirewallPolicy("infra-to-api", {
      name: "Allow api_from to Proxmox API",
      action: "allow",
      protocol: "tcp",
      source: { zone: zone.name, addresses: ["10.20.0.30"] },
      destination: { zone: "Internal", addresses: ["10.1.0.10"], ports: [8006] },
    });
    yield* UniFi.FixedClient("torus", {
      mac: "AA:BB:CC:00:00:01",
      name: "torus",
      address: "192.168.1.10",
      network: "Default",
    });
    return infra;
  });

/** A network the scenario deletes behind the stack's back. */
const vanishing = (allowReplacement?: boolean) =>
  UniFi.Network("lab", {
    name: "Vanishing",
    vlan: 63,
    address: "10.63.0.1/24",
    ...(allowReplacement === undefined ? {} : { allowReplacement }),
  });

/** A network taken over by `id`. */
const otherNetwork = (id: string) =>
  UniFi.Network("other", {
    id,
    name: "Other",
    vlan: 64,
    address: "10.64.0.1/24",
    allowReplacement: true,
  });

/** A network the router renames behind the stack's back, and a fixed address on it, found by its name. */
const renamed = (name: string, mac = "aa:bb:cc:00:00:65", allowReplacement?: boolean) =>
  Effect.gen(function* () {
    const net = yield* UniFi.Network("renamed", { name, vlan: 65, address: "10.65.0.1/24" });
    yield* UniFi.FixedClient("scanner", {
      mac,
      name: "scanner",
      address: "10.65.0.65",
      network: net.name,
      ...(allowReplacement === undefined ? {} : { allowReplacement }),
    });
    return net;
  });

/** The same, with the client's MAC, too, taken from the network's name: known only while deploying. */
const derived = (name: string) =>
  Effect.gen(function* () {
    const net = yield* UniFi.Network("derived", { name, vlan: 67, address: "10.67.0.1/24" });
    yield* UniFi.FixedClient("labeller", {
      mac: net.name.pipe(
        Output.map((known) => (known === "Labels" ? "aa:bb:cc:00:00:67" : "aa:bb:cc:00:00:68")),
      ),
      name: "labeller",
      address: "10.67.0.67",
      network: net.name,
    });
    return net;
  });

/**
 * A client taken over by its MAC, which comes from the network's name, as `derived` has it; on a network by the
 * name `clientNetwork` (default: the stack's).
 */
const tagged = (name: string, clientNetwork?: string) =>
  Effect.gen(function* () {
    const net = yield* UniFi.Network("tagged", { name, vlan: 69, address: "10.69.0.1/24" });
    yield* UniFi.FixedClient("tagger", {
      mac: net.name.pipe(
        Output.map((known) => (known === "Tags" ? "aa:bb:cc:00:00:69" : "aa:bb:cc:00:00:70")),
      ),
      name: "tagger",
      address: "10.69.0.69",
      network: clientNetwork ?? net.name,
    });
    return net;
  }).pipe(adopt(true));

/**
 * A client taken over by its MAC, on a network the scenario renames in the code; its name waits for the network's, so
 * the client is checked only while deploying.
 */
const holder = (name: string, clientNetwork?: string) =>
  Effect.gen(function* () {
    const net = yield* UniFi.Network("held", { name, vlan: 71, address: "10.71.0.1/24" });
    yield* UniFi.FixedClient("holder", {
      mac: "aa:bb:cc:00:00:71",
      name: net.name.pipe(Output.map(() => "holder")),
      address: "10.71.0.71",
      network: clientNetwork ?? net.name,
    });
    return net;
  }).pipe(adopt(true));

/** A fixed address for a badge reader, by MAC, on the network named `networkName` (default: `Default`). */
const badge = (mac: string, allowReplacement?: boolean, networkName = "Default") =>
  UniFi.FixedClient("badge", {
    mac,
    name: "badge",
    address: "192.168.1.52",
    network: networkName,
    ...(allowReplacement === undefined ? {} : { allowReplacement }),
  });

/** A fixed address for a printer, by MAC. */
const printer = (mac: string, allowReplacement?: boolean) =>
  UniFi.FixedClient("printer", {
    mac,
    name: "printer",
    address: "192.168.1.50",
    network: "Default",
    ...(allowReplacement === undefined ? {} : { allowReplacement }),
  });

/** A switch with five ports, for the port scenarios. */
const switchMac = "aa:bb:cc:00:01:00";

const portOf = (fake: UniFi.Fake.FakeRouter, index: number) => {
  const device = fake.devices.get(switchMac);
  return device.ok ? device.value.overrides.get(index) : undefined;
};

/** A network made with the ports, and two ports: one on it, one on the default network. */
const switchPorts = (
  options: {
    readonly name?: string;
    readonly deskIndex?: number;
    /** Put the desk port on a network made in the same deploy, so its props are unresolved while planning. */
    readonly deskOnNew?: boolean;
    /**
     * Take the desk port's number from a network made in the same deploy (its VLAN less 45), so the port itself is
     * unknown while planning.
     */
    readonly deskIndexFromVlan?: number;
    readonly missing?: { readonly device?: string; readonly index?: number };
    readonly deskForward?: "all" | "native";
    /** Rename the desk port's resource to `office`, and give its old id to a new resource for this port. */
    readonly reuseDesk?: number;
  } = {},
) =>
  Effect.gen(function* () {
    const net = yield* UniFi.Network("ports-net", {
      name: "Ports",
      vlan: 45,
      address: "10.45.0.1/24",
    });
    yield* UniFi.DevicePort("uplink", {
      device: "AA:BB:CC:00:01:00",
      index: 3,
      name: options.name ?? "torus",
      network: net.name,
    });
    const deskNetwork =
      options.deskOnNew === true
        ? (yield* UniFi.Network("desk-net", { name: "Desk", vlan: 46, address: "10.46.0.1/24" }))
            .name
        : "Default";
    const deskIndex =
      options.deskIndexFromVlan === undefined
        ? (options.missing?.index ?? options.deskIndex ?? 4)
        : (yield* UniFi.Network("index-net", {
            name: "Index",
            vlan: options.deskIndexFromVlan,
            address: `10.${options.deskIndexFromVlan}.0.1/24`,
          })).vlan.pipe(Output.map((vlan) => vlan - 45));
    const desk = UniFi.DevicePort(options.reuseDesk === undefined ? "desk" : "office", {
      device: options.missing?.device ?? switchMac,
      index: deskIndex,
      name: "desk",
      network: deskNetwork,
      forward: options.deskForward ?? "native",
      taggedVlanMgmt: "block_all",
      settingPreference: "manual",
    });
    yield* options.reuseDesk === undefined ? desk : desk.pipe(renamedFrom("desk"));
    if (options.reuseDesk !== undefined) {
      yield* UniFi.DevicePort("desk", {
        device: switchMac,
        index: options.reuseDesk,
        name: "reused",
        network: "Default",
      });
    }
    return net;
  });

export const scenarios = ({
  test,
  fake,
  timeout,
}: {
  readonly test: Harness["test"];
  readonly fake: Effect.Effect<RefusingRouter, unknown>;
  readonly timeout: number;
}) => {
  test.provider(
    "creates networks, a zone, policies and a fixed address, plans nothing the second time, repairs drift, and removes them",
    (stack) =>
      Effect.gen(function* () {
        const router = yield* fake;
        yield* stack.destroy();

        const first = yield* stack.plan(lab());
        expect(unchanged(first)).toEqual(["create"]);
        const infra = yield* stack.deploy(lab());
        const stored = networkNamed(router, "Infra");
        expect(stored).toMatchObject({
          id: infra.id,
          vlan: 20,
          gateway: "10.20.0.1",
          prefixLength: 24,
          mdns: true,
          dhcp: {
            start: "10.20.0.200",
            stop: "10.20.0.250",
            leaseSeconds: 86_400,
            dnsServers: ["10.20.0.54", "10.20.0.55"],
            domain: "lab.example.test",
          },
        });
        // The network moved from Internal into its zone.
        expect(zoneNamed(router, "Infra")?.networkIds).toEqual([infra.id]);
        expect(zoneNamed(router, "Internal")?.networkIds).not.toContain(infra.id);
        const policies = value(router.policies.list());
        expect(
          Arr.sort(
            Arr.map(policies, (policy) => policy.name),
            Order.String,
          ),
        ).toEqual(["Allow Internal to Infra", "Allow api_from to Proxmox API"]);
        const api = Arr.findFirst(policies, (policy) => policy.protocol === "tcp").pipe(
          Option.getOrUndefined,
        );
        expect(api?.destination).toEqual({
          zoneId: zoneNamed(router, "Internal")?.id ?? "",
          addresses: ["10.1.0.10"],
          ports: [8006],
        });
        expect(clientWith(router, "aa:bb:cc:00:00:01")).toMatchObject({
          name: "torus",
          fixedIp: "192.168.1.10",
          networkId: networkNamed(router, "Default")?.id ?? "",
        });

        // Nothing changed: nothing to do.
        const again = yield* stack.plan(lab());
        expect(unchanged(again)).toEqual(["noop"]);

        // A change of the DHCP range is an update in place: the network keeps its id.
        // (What refers to the network's outputs is planned as an update too, and changes nothing.)
        const changing = yield* stack.plan(lab({ dhcpStop: "10.20.0.240" }));
        expect(actions(changing)).toMatchObject({ infra: "update", torus: "noop" });
        const zoneId = zoneNamed(router, "Infra")?.id;
        const changed = yield* stack.deploy(lab({ dhcpStop: "10.20.0.240" }));
        expect(changed.id).toBe(infra.id);
        expect(networkNamed(router, "Infra")?.dhcp?.stop).toBe("10.20.0.240");
        expect(zoneNamed(router, "Infra")?.id).toBe(zoneId);

        // Changed by hand: the plan sees it, the deploy puts it back.
        const current = yield* Effect.fromNullishOr(networkNamed(router, "Infra"));
        const { id: _, system: __, ...spec } = current;
        expect(router.networks.update(infra.id, { ...spec, mdns: false }).ok).toBe(true);
        const seen = yield* stack.plan(lab({ dhcpStop: "10.20.0.240" }));
        expect(actions(seen)).toMatchObject({ infra: "update" });
        yield* stack.deploy(lab({ dhcpStop: "10.20.0.240" }));
        expect(networkNamed(router, "Infra")?.mdns).toBe(true);

        // Removed: the network, its zone and the policies are gone; the client stays, without name or address.
        yield* stack.destroy();
        expect(networkNamed(router, "Infra")).toBeUndefined();
        expect(zoneNamed(router, "Infra")).toBeUndefined();
        expect(value(router.policies.list())).toEqual([]);
        expect(clientWith(router, "aa:bb:cc:00:00:01")).toMatchObject({
          name: "",
          fixedIp: undefined,
        });
      }),
    { timeout },
  );

  test.provider(
    "takes over existing objects by name, MAC or id only when adopted, and creates nothing next to them",
    (stack) =>
      Effect.gen(function* () {
        const router = yield* fake;
        yield* stack.destroy();
        const personal = value(router.networks.create(network("Personal", 40)));
        const legacy = value(router.networks.create(network("Legacy", 41)));
        const phone = value(router.clients.create(client("aa:bb:cc:00:00:40", "")));

        const declared = Effect.gen(function* () {
          const net = yield* UniFi.Network("personal", {
            name: "Personal",
            vlan: 40,
            address: "10.40.0.1/24",
            dhcp: { start: "10.40.0.100", stop: "10.40.0.200" },
          });
          // Found by its id: the name it gets here is a rename.
          yield* UniFi.Network("guests", {
            id: legacy.id,
            name: "Guests",
            vlan: 41,
            address: "10.41.0.1/24",
          });
          // One of the router's own zones: its networks set here, the zone itself never deleted.
          yield* UniFi.FirewallZone("internal", {
            name: "Internal",
            networks: ["Default", net.name],
          });
          yield* UniFi.FixedClient("phone", {
            mac: "aa:bb:cc:00:00:40",
            name: "phone",
            address: "10.40.0.40",
            network: net.name,
          });
          return net;
        });

        const counts = () => ({
          networks: value(router.networks.list()).length,
          zones: value(router.zones.list()).length,
          clients: value(router.clients.list()).length,
        });
        const before = counts();

        // Not adopted: refused, and nothing on the router changes.
        const refused: unknown = yield* Effect.flip(stack.deploy(declared));
        expect(refused).toBeInstanceOf(OwnedBySomeoneElse);
        expect(counts()).toEqual(before);
        expect(networkNamed(router, "Personal")?.dhcp).toBeUndefined();

        // Adopted: the same objects, changed in place.
        yield* stack.deploy(declared.pipe(adopt(true)));
        expect(counts()).toEqual(before);
        expect(networkNamed(router, "Personal")).toMatchObject({
          id: personal.id,
          dhcp: { start: "10.40.0.100", stop: "10.40.0.200" },
        });
        expect(networkNamed(router, "Guests")?.id).toBe(legacy.id);
        expect(networkNamed(router, "Legacy")).toBeUndefined();
        expect(clientWith(router, "aa:bb:cc:00:00:40")).toMatchObject({
          id: phone.id,
          name: "phone",
          fixedIp: "10.40.0.40",
          networkId: personal.id,
        });
        const again = yield* stack.plan(declared);
        expect(unchanged(again)).toEqual(["noop"]);

        // Removed: what was adopted is the stack's now and goes; the router's own zone stays.
        yield* stack.destroy();
        expect(networkNamed(router, "Personal")).toBeUndefined();
        expect(networkNamed(router, "Guests")).toBeUndefined();
        expect(zoneNamed(router, "Internal")).toBeDefined();
        expect(clientWith(router, "aa:bb:cc:00:00:40")).toMatchObject({
          name: "",
          fixedIp: undefined,
        });
      }),
    { timeout },
  );

  test.provider(
    "refuses a change that needs a new object unless allowReplacement is set",
    (stack) =>
      Effect.gen(function* () {
        const router = yield* fake;
        yield* stack.destroy();
        yield* stack.deploy(printer("aa:bb:cc:00:00:50"));

        // A new MAC is another device: refused while planning, nothing changes.
        const refused: unknown = yield* Effect.flip(stack.plan(printer("aa:bb:cc:00:00:51")));
        expect(refused).toBeInstanceOf(UniFi.ReplacementRequired);
        expect(String(refused)).toContain("mac: aa:bb:cc:00:00:50 -> aa:bb:cc:00:00:51");
        expect(clientWith(router, "aa:bb:cc:00:00:50")?.fixedIp).toBe("192.168.1.50");

        // Allowed: the old device gives the address up, the new one takes it.
        const planned = yield* stack.plan(printer("aa:bb:cc:00:00:51", true));
        expect(actions(planned)).toEqual({ printer: "replace" });
        yield* stack.deploy(printer("aa:bb:cc:00:00:51", true));
        expect(clientWith(router, "aa:bb:cc:00:00:50")).toMatchObject({
          name: "",
          fixedIp: undefined,
        });
        expect(clientWith(router, "aa:bb:cc:00:00:51")).toMatchObject({
          name: "printer",
          fixedIp: "192.168.1.50",
        });

        yield* stack.destroy();
      }),
    { timeout },
  );

  test.provider(
    "an id that finds nothing, or a network gone from the router, is never made again unless allowed",
    (stack) =>
      Effect.gen(function* () {
        const router = yield* fake;
        yield* stack.destroy();

        // The object meant to be taken over is not there: nothing is made in its place.
        const missing: unknown = yield* Effect.flip(
          stack.plan(
            UniFi.Network("adopted", {
              id: "no-such-network",
              name: "Adopted",
              vlan: 62,
              address: "10.62.0.1/24",
            }).pipe(adopt(true)),
          ),
        );
        expect(missing).toBeInstanceOf(UniFi.ReferenceNotFound);
        expect(networkNamed(router, "Adopted")).toBeUndefined();

        // Taken over by its id, then deleted by hand: a new network can't be the one the id names.
        const existing = value(router.networks.create(network("Adopted", 62)));
        const byId = UniFi.Network("adopted", {
          id: existing.id,
          name: "Adopted",
          vlan: 62,
          address: "10.62.0.1/24",
          allowReplacement: true,
        });
        yield* stack.deploy(byId.pipe(adopt(true)));
        expect(router.networks.remove(existing.id).ok).toBe(true);
        const gone: unknown = yield* Effect.flip(stack.plan(byId));
        expect(gone).toBeInstanceOf(UniFi.ReferenceNotFound);
        expect(networkNamed(router, "Adopted")).toBeUndefined();
        yield* stack.destroy();

        // Another id, one nothing has: never planned as a replacement.
        const other = value(router.networks.create(network("Other", 64)));
        yield* stack.deploy(otherNetwork(other.id).pipe(adopt(true)));
        const unknown: unknown = yield* Effect.flip(stack.plan(otherNetwork("no-such-network")));
        expect(unknown).toBeInstanceOf(UniFi.ReferenceNotFound);
        expect(networkNamed(router, "Other")?.id).toBe(other.id);
        yield* stack.destroy();

        // Deleted by hand: making it again is a new network, refused like any replacement.
        const deployed = yield* stack.deploy(vanishing());
        expect(router.networks.remove(deployed.id).ok).toBe(true);
        const refused: unknown = yield* Effect.flip(stack.plan(vanishing()));
        expect(refused).toBeInstanceOf(UniFi.ReplacementRequired);
        expect(String(refused)).toContain(`network ${deployed.id} is gone from the router`);
        expect(networkNamed(router, "Vanishing")).toBeUndefined();

        const planned = yield* stack.plan(vanishing(true));
        expect(actions(planned)).toEqual({ lab: "replace" });
        const made = yield* stack.deploy(vanishing(true));
        expect(made.id).not.toBe(deployed.id);
        expect(networkNamed(router, "Vanishing")?.id).toBe(made.id);
        yield* stack.destroy();
        expect(networkNamed(router, "Vanishing")).toBeUndefined();
      }),
    { timeout },
  );

  test.provider(
    "a refused read fails the plan and the removal, and is never taken for a missing object",
    (stack) =>
      Effect.gen(function* () {
        const router = yield* fake;
        yield* stack.destroy();
        const declared = UniFi.Network("lab", { name: "Lab", vlan: 60, address: "10.60.0.1/24" });
        const deployed = yield* stack.deploy(declared);

        router.deny("networks");
        const plan: unknown = yield* Effect.flip(stack.plan(declared));
        expect(plan).toBeInstanceOf(UniFi.RouterForbidden);
        const removal: unknown = yield* Effect.flip(stack.destroy());
        expect(removal).toBeInstanceOf(DestroyError);
        expect(removal instanceof DestroyError ? removal.message : "").toContain("RouterForbidden");
        router.allow("networks");
        expect(networkNamed(router, "Lab")?.id).toBe(deployed.id);

        // The removal was cut short, so Alchemy makes the network again; its id in the state finds the one there.
        const retried = yield* stack.plan(declared);
        expect(unchanged(retried)).toEqual(["create"]);
        expect((yield* stack.deploy(declared)).id).toBe(deployed.id);
        expect(
          Arr.filter(value(router.networks.list()), (stored) => stored.name === "Lab"),
        ).toHaveLength(1);
        const again = yield* stack.plan(declared);
        expect(unchanged(again)).toEqual(["noop"]);
        yield* stack.destroy();
        expect(networkNamed(router, "Lab")).toBeUndefined();
      }).pipe(
        Effect.ensuring(
          fake.pipe(
            Effect.map((router) => router.allow("networks")),
            Effect.ignore,
          ),
        ),
      ),
    { timeout },
  );

  test.provider(
    "a VLAN another network has is refused by the router, and nothing is made",
    (stack) =>
      Effect.gen(function* () {
        const router = yield* fake;
        yield* stack.destroy();
        const clash = UniFi.Network("clash", { name: "Clash", vlan: 1, address: "10.70.0.1/24" });
        const refused: unknown = yield* Effect.flip(stack.deploy(clash));
        expect(refused).toBeInstanceOf(UniFi.RouterConflict);
        expect(networkNamed(router, "Clash")).toBeUndefined();
        // A name nothing has: refused before anything is made.
        const missing: unknown = yield* Effect.flip(
          stack.deploy(
            UniFi.FirewallZone("nowhere", { name: "Nowhere", networks: ["No such network"] }),
          ),
        );
        expect(missing).toBeInstanceOf(UniFi.ReferenceNotFound);
        expect(zoneNamed(router, "Nowhere")).toBeUndefined();
        yield* stack.destroy();
      }),
    { timeout },
  );

  test.provider(
    "a network renamed on the router and then in the code passes on its new name, not the one in the state",
    (stack) =>
      Effect.gen(function* () {
        const router = yield* fake;
        yield* stack.destroy();
        yield* stack.deploy(renamed("Scanners"));
        const ours = yield* Effect.fromNullishOr(networkNamed(router, "Scanners"));

        // Renamed by hand, and the old name given to another network; the code then takes the new name.
        const { id, system: _, ...spec } = ours;
        value(router.networks.update(id, { ...spec, name: "Scanners 2" }));
        const other = value(router.networks.create(network("Scanners", 66)));
        // Nothing on the router to change, but the state still has the old name: refreshed, never left as it is.
        const planned = yield* stack.plan(renamed("Scanners 2"));
        expect(actions(planned)["renamed"]).toBe("update");
        // The network's name is not known while planning then, but a new MAC is: still refused, not an update.
        const refused: unknown = yield* Effect.flip(
          stack.plan(renamed("Scanners 2", "aa:bb:cc:00:00:66")),
        );
        expect(refused).toBeInstanceOf(UniFi.ReplacementRequired);
        expect(String(refused)).toContain("mac: aa:bb:cc:00:00:65 -> aa:bb:cc:00:00:66");
        // The client moved by hand onto the network that has the old name: the deploy puts it back.
        const scanner = yield* Effect.fromNullishOr(clientWith(router, "aa:bb:cc:00:00:65"));
        const { id: scannerId, system: __, ...scannerSpec } = scanner;
        value(router.clients.update(scannerId, { ...scannerSpec, networkId: other.id }));
        yield* stack.deploy(renamed("Scanners 2"));
        expect(clientWith(router, "aa:bb:cc:00:00:65")?.networkId).toBe(id);
        expect(clientWith(router, "aa:bb:cc:00:00:66")).toBeUndefined();
        const again = yield* stack.plan(renamed("Scanners 2"));
        expect(unchanged(again)).toEqual(["noop"]);

        // The client deleted by hand while the network is renamed: seen while planning, though its props wait for
        // the network's name, so the plan replaces it (allowed) instead of failing the deploy.
        value(router.clients.remove(scannerId));
        const net = yield* Effect.fromNullishOr(networkNamed(router, "Scanners 2"));
        const { id: _netId, system: ___, ...netSpec } = net;
        value(router.networks.update(id, { ...netSpec, name: "Scanners 3" }));
        const lost = yield* stack.plan(renamed("Scanners 3", "aa:bb:cc:00:00:65", true));
        expect(actions(lost)["scanner"]).toBe("replace");
        yield* stack.deploy(renamed("Scanners 3", "aa:bb:cc:00:00:65", true));
        expect(clientWith(router, "aa:bb:cc:00:00:65")).toMatchObject({
          name: "scanner",
          networkId: id,
        });

        yield* stack.destroy();
        value(router.networks.remove(other.id));
      }),
    { timeout },
  );

  test.provider(
    "a change needing a new object, known only while deploying, is refused then, not written onto the old one",
    (stack) =>
      Effect.gen(function* () {
        const router = yield* fake;
        yield* stack.destroy();
        yield* stack.deploy(derived("Labels"));
        const net = yield* Effect.fromNullishOr(networkNamed(router, "Labels"));
        const { id, system: _, ...spec } = net;
        value(router.networks.update(id, { ...spec, name: "Labels 2" }));

        // The MAC waits for the network's name: planned as an update, refused once known.
        const planned = yield* stack.plan(derived("Labels 2"));
        expect(actions(planned)["labeller"]).toBe("update");
        const refused: unknown = yield* Effect.flip(stack.deploy(derived("Labels 2")));
        expect(refused).toBeInstanceOf(UniFi.ReplacementRequired);
        expect(String(refused)).toContain(
          "mac: aa:bb:cc:00:00:67 -> aa:bb:cc:00:00:68 (known only while deploying)",
        );
        expect(clientWith(router, "aa:bb:cc:00:00:67")?.name).toBe("labeller");
        expect(clientWith(router, "aa:bb:cc:00:00:68")).toBeUndefined();
        // Planned again, with the name known: the replacement shows, and is refused as it isn't allowed.
        const again: unknown = yield* Effect.flip(stack.plan(derived("Labels 2")));
        expect(again).toBeInstanceOf(UniFi.ReplacementRequired);

        yield* stack.destroy();
      }),
    { timeout },
  );

  test.provider(
    "an adoption interrupted and tried again with a MAC known only while deploying is refused, not written",
    (stack) =>
      Effect.gen(function* () {
        const router = yield* fake;
        yield* stack.destroy();
        const seen = value(router.clients.create(client("aa:bb:cc:00:00:69", "")));

        // Taken over, then the deploy fails on its network: the state keeps the client the stack took over.
        const failed: unknown = yield* Effect.flip(stack.deploy(tagged("Tags", "Nowhere")));
        expect(failed).toBeInstanceOf(UniFi.ReferenceNotFound);
        const net = yield* Effect.fromNullishOr(networkNamed(router, "Tags"));
        const { id, system: _, ...spec } = net;
        value(router.networks.update(id, { ...spec, name: "Tags 2" }));

        // Tried again with the network renamed: the MAC, known only now, names another device.
        const refused: unknown = yield* Effect.flip(stack.deploy(tagged("Tags 2")));
        expect(refused).toBeInstanceOf(UniFi.ReplacementRequired);
        expect(String(refused)).toContain("plan again");
        expect(clientWith(router, "aa:bb:cc:00:00:69")?.id).toBe(seen.id);
        expect(clientWith(router, "aa:bb:cc:00:00:70")).toBeUndefined();

        yield* stack.destroy();
      }),
    { timeout },
  );

  test.provider(
    "a replacement that removes the old client first checks the new one before: its network, and a client never taken over",
    (stack) =>
      Effect.gen(function* () {
        const router = yield* fake;
        yield* stack.destroy();
        yield* stack.deploy(badge("aa:bb:cc:00:00:52"));

        // Its network is missing: refused before the old client gives its address up.
        const missing: unknown = yield* Effect.flip(
          stack.deploy(badge("aa:bb:cc:00:00:53", true, "Nowhere")),
        );
        expect(missing).toBeInstanceOf(UniFi.ReferenceNotFound);
        expect(clientWith(router, "aa:bb:cc:00:00:52")?.fixedIp).toBe("192.168.1.52");
        yield* stack.destroy();

        // A device the router has already: Alchemy can't hand it over once the old client goes first, so refused
        // before that, even with adopt(true). (A removed client stays on the router, without its name and address:
        // deployed again, it is taken over again.)
        yield* stack.deploy(badge("aa:bb:cc:00:00:52").pipe(adopt(true)));
        value(router.clients.create(client("aa:bb:cc:00:00:54", "")));
        const known: unknown = yield* Effect.flip(
          stack.deploy(badge("aa:bb:cc:00:00:54", true).pipe(adopt(true))),
        );
        expect(known).toBeInstanceOf(UniFi.NotTakenOver);
        expect(String(known)).toContain("remove the resource and deploy");
        expect(clientWith(router, "aa:bb:cc:00:00:52")?.fixedIp).toBe("192.168.1.52");
        expect(clientWith(router, "aa:bb:cc:00:00:54")).toMatchObject({
          name: "",
          fixedIp: undefined,
        });
        yield* stack.destroy();

        // The router sees the new device only once the old client gave its address up: never changed.
        yield* stack.deploy(badge("aa:bb:cc:00:00:52").pipe(adopt(true)));
        router.afterUpdate("clients", () => {
          value(router.clients.create(client("aa:bb:cc:00:00:55", "")));
        });
        const appeared: unknown = yield* Effect.flip(
          stack.deploy(badge("aa:bb:cc:00:00:55", true)),
        );
        expect(appeared).toBeInstanceOf(UniFi.NotTakenOver);
        expect(clientWith(router, "aa:bb:cc:00:00:55")).toMatchObject({
          name: "",
          fixedIp: undefined,
        });

        yield* stack.destroy();
      }),
    { timeout },
  );

  test.provider(
    "an adoption interrupted and tried again after the client went away is refused, not made anew",
    (stack) =>
      Effect.gen(function* () {
        const router = yield* fake;
        yield* stack.destroy();
        const seen = value(router.clients.create(client("aa:bb:cc:00:00:71", "")));

        // Taken over, then the deploy fails on its network: the state keeps the client the stack took over.
        const failed: unknown = yield* Effect.flip(stack.deploy(holder("Held", "Nowhere")));
        expect(failed).toBeInstanceOf(UniFi.ReferenceNotFound);

        // Tried again; the client is removed from the router after the plan, while the network is renamed.
        router.afterUpdate("networks", () => {
          value(router.clients.remove(seen.id));
        });
        const refused: unknown = yield* Effect.flip(stack.deploy(holder("Held 2")));
        expect(refused).toBeInstanceOf(UniFi.ReplacementRequired);
        expect(String(refused)).toContain("gone from the router since the plan");
        expect(clientWith(router, "aa:bb:cc:00:00:71")).toBeUndefined();
        // Planned again, the plan sees it gone: a replacement, refused as it isn't allowed.
        const again: unknown = yield* Effect.flip(stack.plan(holder("Held 2")));
        expect(again).toBeInstanceOf(UniFi.ReplacementRequired);
        expect(String(again)).toContain("set allowReplacement");

        yield* stack.destroy();
      }),
    { timeout },
  );

  test.provider(
    "a removal cut short and then a new MAC: the refusal says how to get out, and that works",
    (stack) =>
      Effect.gen(function* () {
        const router = yield* fake;
        yield* stack.destroy();
        yield* stack.deploy(badge("aa:bb:cc:00:00:56"));
        router.deny("clients");
        const removal: unknown = yield* Effect.flip(stack.destroy());
        expect(removal).toBeInstanceOf(DestroyError);
        router.allow("clients");

        // Alchemy redoes the removal as a create of the old client, which the new MAC can't be.
        const planned = yield* stack.plan(badge("aa:bb:cc:00:00:57", true));
        expect(actions(planned)).toEqual({ badge: "create" });
        const refused: unknown = yield* Effect.flip(stack.deploy(badge("aa:bb:cc:00:00:57", true)));
        expect(refused).toBeInstanceOf(UniFi.ReplacementRequired);
        expect(String(refused)).toContain("deploy once with the old value");

        // As it says: the old value, then the change.
        yield* stack.deploy(badge("aa:bb:cc:00:00:56"));
        yield* stack.deploy(badge("aa:bb:cc:00:00:57", true));
        expect(clientWith(router, "aa:bb:cc:00:00:56")?.fixedIp).toBeUndefined();
        expect(clientWith(router, "aa:bb:cc:00:00:57")).toMatchObject({
          name: "badge",
          fixedIp: "192.168.1.52",
        });
        yield* stack.destroy();

        // Cut short after the router removed it: made anew, but only when allowed.
        const deployed = yield* stack.deploy(vanishing());
        router.deny("networks");
        const cut: unknown = yield* Effect.flip(stack.destroy());
        expect(cut).toBeInstanceOf(DestroyError);
        router.allow("networks");
        value(router.networks.remove(deployed.id));
        const gone: unknown = yield* Effect.flip(stack.plan(vanishing()));
        expect(gone).toBeInstanceOf(UniFi.ReplacementRequired);
        expect(String(gone)).toContain("set allowReplacement");
        const made = yield* stack.deploy(vanishing(true));
        expect(made.id).not.toBe(deployed.id);
        expect(networkNamed(router, "Vanishing")?.id).toBe(made.id);

        yield* stack.destroy();
      }),
    { timeout },
  );

  test.provider(
    "sets switch ports when adopted, keeps the device's other ports, repairs drift, and leaves ports as they are when removed",
    (stack) =>
      Effect.gen(function* () {
        const router = yield* fake;
        yield* stack.destroy();
        router.devices.add(switchMac, 5);
        // Set by hand before: another port's settings, which no resource here names.
        const other = { name: "printer", forward: "all" };
        expect(router.devices.setOverrides(switchMac, new Map([[2, other]])).ok).toBe(true);

        // A port the router doesn't have fails the first deploy, also checked only then (its network is new): nothing
        // is taken over, and the stack still goes.
        const firstMissing: unknown = yield* Effect.flip(
          stack.deploy(switchPorts({ missing: { index: 9 }, deskOnNew: true }).pipe(adopt(true))),
        );
        expect(firstMissing).toBeInstanceOf(UniFi.PortNotFound);
        yield* stack.destroy();
        expect(networkNamed(router, "Ports")).toBeUndefined();
        expect(networkNamed(router, "Desk")).toBeUndefined();
        // The same for a port number that can't be one.
        const invalidIndex: unknown = yield* Effect.flip(
          stack.deploy(switchPorts({ missing: { index: 0 }, deskOnNew: true }).pipe(adopt(true))),
        );
        expect(invalidIndex).toBeInstanceOf(UniFi.InvalidUniFiProps);
        yield* stack.destroy();
        expect(networkNamed(router, "Desk")).toBeUndefined();
        // `uplink` was taken over and written: its port keeps that. Back to the hand-set ports alone.
        expect(router.devices.setOverrides(switchMac, new Map([[2, other]])).ok).toBe(true);

        // A port is always there: taken over only when adopted.
        const refused: unknown = yield* Effect.flip(stack.deploy(switchPorts()));
        expect(refused).toBeInstanceOf(OwnedBySomeoneElse);
        expect(portOf(router, 3)).toBeUndefined();

        const net = yield* stack.deploy(switchPorts().pipe(adopt(true)));
        expect(portOf(router, 2)).toEqual(other);
        expect(portOf(router, 3)).toEqual({
          name: "torus",
          nativeNetworkId: net.id,
          forward: "all",
          taggedVlanMgmt: "auto",
          settingPreference: "auto",
        });
        expect(portOf(router, 4)).toEqual({
          name: "desk",
          nativeNetworkId: networkNamed(router, "Default")?.id,
          forward: "native",
          taggedVlanMgmt: "block_all",
          settingPreference: "manual",
        });
        const again = yield* stack.plan(switchPorts());
        expect(unchanged(again)).toEqual(["noop"]);

        // Changed by hand: the plan sees it, the deploy puts it back.
        const device = value(router.devices.get(switchMac));
        const overrides = new Map(device.overrides);
        overrides.set(3, { ...overrides.get(3), forward: "disabled" });
        expect(router.devices.setOverrides(switchMac, overrides).ok).toBe(true);
        const drifted = yield* stack.plan(switchPorts());
        expect(actions(drifted)).toMatchObject({ uplink: "update", desk: "noop" });
        yield* stack.deploy(switchPorts());
        expect(portOf(router, 3)?.forward).toBe("all");

        // A port not known while planning is a replacement: another one is taken over only when adopted...
        const unknownPort = yield* stack.plan(switchPorts({ deskIndexFromVlan: 50 }));
        expect(actions(unknownPort)).toMatchObject({ "index-net": "create", desk: "replace" });
        const elsewhere: unknown = yield* Effect.flip(
          stack.deploy(switchPorts({ deskIndexFromVlan: 50 })),
        );
        expect(elsewhere).toBeInstanceOf(OwnedBySomeoneElse);
        expect(portOf(router, 5)).toBeUndefined();
        // ...and so is the same one: the plan couldn't tell.
        const same: unknown = yield* Effect.flip(
          stack.deploy(switchPorts({ deskIndexFromVlan: 49 })),
        );
        expect(same).toBeInstanceOf(OwnedBySomeoneElse);
        yield* stack.deploy(switchPorts({ deskIndexFromVlan: 49 }).pipe(adopt(true)));
        expect(portOf(router, 4)?.name).toBe("desk");
        yield* stack.deploy(switchPorts());

        // A rename is an update. Another port number is another port, there already: taken over only when
        // adopted, and the old one keeps its settings.
        const moving = yield* stack.plan(switchPorts({ name: "kestrel", deskIndex: 5 }));
        expect(actions(moving)).toMatchObject({ uplink: "update", desk: "replace" });
        // Known before the rest of the props: still another port, whatever else is unresolved.
        const movingOnNew = yield* stack.plan(switchPorts({ deskIndex: 5, deskOnNew: true }));
        expect(actions(movingOnNew)).toMatchObject({ "desk-net": "create", desk: "replace" });
        const moved: unknown = yield* Effect.flip(
          stack.deploy(switchPorts({ name: "kestrel", deskIndex: 5 })),
        );
        expect(moved).toBeInstanceOf(OwnedBySomeoneElse);
        expect(portOf(router, 5)).toBeUndefined();
        yield* stack.deploy(switchPorts({ name: "kestrel", deskIndex: 5 }).pipe(adopt(true)));
        expect(portOf(router, 3)?.name).toBe("kestrel");
        expect(portOf(router, 4)?.name).toBe("desk");
        expect(portOf(router, 5)).toMatchObject({ name: "desk", forward: "native" });
        expect(portOf(router, 2)).toEqual(other);

        // Changed by hand to what the props now say: nothing to write, but the state's settings are new.
        const forwarded = new Map(value(router.devices.get(switchMac)).overrides);
        forwarded.set(5, { ...forwarded.get(5), forward: "all" });
        expect(router.devices.setOverrides(switchMac, forwarded).ok).toBe(true);
        const catchingUp = yield* stack.plan(
          switchPorts({ name: "kestrel", deskIndex: 5, deskForward: "all" }),
        );
        expect(actions(catchingUp)).toMatchObject({ uplink: "noop", desk: "update" });
        yield* stack.deploy(switchPorts({ name: "kestrel", deskIndex: 5, deskForward: "all" }));
        const caughtUp = yield* stack.plan(
          switchPorts({ name: "kestrel", deskIndex: 5, deskForward: "all" }),
        );
        expect(unchanged(caughtUp)).toEqual(["noop"]);
        forwarded.set(5, { ...forwarded.get(5), forward: "native" });
        expect(router.devices.setOverrides(switchMac, forwarded).ok).toBe(true);

        const relabelled = new Map(value(router.devices.get(switchMac)).overrides);
        relabelled.set(3, { ...relabelled.get(3), name: "camera" });
        expect(router.devices.setOverrides(switchMac, relabelled).ok).toBe(true);
        const renaming = yield* stack.plan(switchPorts({ name: "camera", deskIndex: 5 }));
        expect(actions(renaming)).toMatchObject({ uplink: "update" });
        yield* stack.deploy(switchPorts({ name: "camera", deskIndex: 5 }));
        const settled = yield* stack.plan(switchPorts({ name: "camera", deskIndex: 5 }));
        expect(unchanged(settled)).toEqual(["noop"]);

        // A port or a device the router doesn't have fails the plan.
        const noPort: unknown = yield* Effect.flip(
          stack.plan(switchPorts({ missing: { index: 9 } })),
        );
        expect(noPort).toBeInstanceOf(UniFi.PortNotFound);
        const noDevice: unknown = yield* Effect.flip(
          stack.plan(switchPorts({ missing: { device: "aa:bb:cc:00:01:ff" } })),
        );
        expect(noDevice).toBeInstanceOf(UniFi.PortNotFound);

        // Removed: the ports keep their settings, port 3 the network deleted with the stack.
        yield* stack.destroy();
        expect(portOf(router, 3)?.name).toBe("camera");
        expect(portOf(router, 5)?.name).toBe("desk");

        // Another port written while port 3 names the deleted network: port 3 goes back as it is.
        const another = new Map(value(router.devices.get(switchMac)).overrides);
        another.set(5, { ...another.get(5), name: "spare" });
        expect(router.devices.setOverrides(switchMac, another).ok).toBe(true);

        // Made again: writing a port sends that one back as it is.
        yield* stack.deploy(switchPorts({ deskIndex: 5 }).pipe(adopt(true)));
        expect(portOf(router, 3)?.nativeNetworkId).toBe(networkNamed(router, "Ports")?.id);

        // An id a rename gave up is made again without asking `read`, adopt or not: it writes no port.
        const reused: unknown = yield* Effect.flip(
          stack.deploy(switchPorts({ deskIndex: 5, reuseDesk: 1 }).pipe(adopt(true))),
        );
        expect(reused).toBeInstanceOf(UniFi.PortNotAdopted);
        expect(portOf(router, 1)).toBeUndefined();
        yield* stack.destroy();
      }),
    { timeout },
  );
};
