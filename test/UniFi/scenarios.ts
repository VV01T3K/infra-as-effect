/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// The UniFi tests, shared by the local providers (the in-memory router directly) and the live ones (the same router
// behind an HTTPS stub of the router's APIs). Each file supplies the in-memory router, to set it up and look inside.
// The tests share it, so each uses VLANs, names and MAC addresses of its own.
import { expect } from "bun:test";
import type * as Test from "@alchemy.run/test/Bun";
import { adopt, OwnedBySomeoneElse } from "alchemy/AdoptPolicy";
import { DestroyError } from "alchemy/Apply";
import * as Plan from "alchemy/Plan";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as UniFi from "../../src/UniFi/index.ts";
import type { ClientSpec, NetworkSpec } from "../../src/UniFi/Router.ts";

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

/** A fixed address for a printer, by MAC. */
const printer = (mac: string, allowReplacement?: boolean) =>
  UniFi.FixedClient("printer", {
    mac,
    name: "printer",
    address: "192.168.1.50",
    network: "Default",
    ...(allowReplacement === undefined ? {} : { allowReplacement }),
  });

export const scenarios = ({
  test,
  fake,
  timeout,
}: {
  readonly test: Harness["test"];
  readonly fake: Effect.Effect<UniFi.Fake.FakeRouter, unknown>;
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
};
