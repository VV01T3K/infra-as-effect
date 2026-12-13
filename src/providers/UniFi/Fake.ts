import * as Arr from "effect/Array";
// An in-memory UniFi router with the rules the resources depend on: unique names, VLANs and MACs; one zone per
// network; built-in objects kept; a zone in use kept; a device's port overrides only for its ports. Behind the local providers and test/providers/UniFi/Stub.ts.
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Num from "effect/Number";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import type {
  ClientSpec,
  NetworkSpec,
  PolicySpec,
  PortSettings,
  Stored,
  ZoneSpec,
} from "./Router.ts";

export type Kind = "networks" | "zones" | "policies" | "clients" | "devices";

/** Why the fake refused a call, as the real router's answer would say it. */
export interface Refusal {
  readonly status: "Forbidden" | "NotFound" | "Conflict" | "BadRequest";
  readonly message: string;
}

export type Outcome<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly refusal: Refusal };

const ok = <A>(value: A): Outcome<A> => ({ ok: true, value });
const refuse = <A>(status: Refusal["status"], message: string): Outcome<A> => ({
  ok: false,
  refusal: { status, message },
});

/** One kind of object on the router. */
export interface Table<Spec> {
  readonly list: () => Outcome<ReadonlyArray<Stored<Spec>>>;
  readonly create: (spec: Spec) => Outcome<Stored<Spec>>;
  readonly update: (id: string, spec: Spec) => Outcome<Stored<Spec>>;
  readonly remove: (id: string) => Outcome<void>;
}

/** A device the router manages: a switch, or the gateway itself. */
export interface Device {
  readonly id: string;
  /** Lowercase. */
  readonly mac: string;
  /** How many ports it has, numbered from 1. */
  readonly ports: number;
  /** The overrides of its ports, by port number; a port without one has every default. */
  readonly overrides: ReadonlyMap<number, PortSettings>;
}

/** The devices the router manages. There is no call per port: the classic API writes a device's whole list. */
export interface Devices {
  /** A device the router adopts, with `ports` ports and no overrides. */
  readonly add: (mac: string, ports: number) => Device;
  readonly list: () => Outcome<ReadonlyArray<Device>>;
  readonly get: (mac: string) => Outcome<Device>;
  /**
   * Sets every override of the device: a port left out loses its own. Only overrides that change are checked: one
   * sent back as the router has it stays, even when it names a network deleted since.
   */
  readonly setOverrides: (
    mac: string,
    overrides: ReadonlyMap<number, PortSettings>,
  ) => Outcome<Device>;
}

export interface FakeRouter {
  readonly networks: Table<NetworkSpec>;
  readonly zones: Table<ZoneSpec>;
  readonly policies: Table<PolicySpec>;
  readonly clients: Table<ClientSpec>;
  readonly devices: Devices;
}

/** The built-in zones a new router has, by name. `Internal` holds the default network. */
export const builtInZones = ["Internal", "External", "Gateway", "Vpn", "Hotspot", "Dmz"];

const same = (a: string, b: string) => Str.toLowerCase(a) === Str.toLowerCase(b);

/** What a kind adds to the shared create, update and remove. */
interface Rules<Spec> {
  readonly check: (spec: Spec, current: Stored<Spec> | undefined) => Outcome<void>;
  readonly removable: (current: Stored<Spec>) => Outcome<void>;
  readonly saved: (stored: Stored<Spec>, created: boolean) => void;
  readonly removed: (current: Stored<Spec>) => void;
}

/** Whether two overrides of a port say the same. */
const unchanged = (before: PortSettings | undefined, after: PortSettings) =>
  before !== undefined &&
  before.name === after.name &&
  before.nativeNetworkId === after.nativeNetworkId &&
  before.forward === after.forward &&
  before.taggedVlanMgmt === after.taggedVlanMgmt &&
  before.settingPreference === after.settingPreference;

const always = () => ok(undefined);
const nothing = () => undefined;

/** A new router: the default network (VLAN 1) in the Internal zone, and the other built-in zones, empty. */
export const make = (): FakeRouter => {
  // Ids unique across fakes, as the router's are across sites; numbered, so their order is the creation order.
  const prefix = Str.slice(0, 24)(SecureRandom.uuidV4Unsafe());
  let next = 0;
  const newId = () => {
    next += 1;
    return `${prefix}${Str.padStart(12, "0")(String(next))}`;
  };
  const networks = new Map<string, Stored<NetworkSpec>>();
  const zones = new Map<string, Stored<ZoneSpec>>();
  const policies = new Map<string, Stored<PolicySpec>>();
  const clients = new Map<string, Stored<ClientSpec>>();

  const defaultNetwork: Stored<NetworkSpec> = {
    id: newId(),
    system: true,
    name: "Default",
    vlan: 1,
    gateway: "192.168.1.1",
    prefixLength: 24,
    dhcp: {
      start: "192.168.1.6",
      stop: "192.168.1.254",
      leaseSeconds: 86_400,
      dnsServers: [],
      domain: undefined,
    },
    mdns: true,
  };
  networks.set(defaultNetwork.id, defaultNetwork);
  for (const name of builtInZones) {
    const id = newId();
    zones.set(id, {
      id,
      system: true,
      name,
      networkIds: name === "Internal" ? [defaultNetwork.id] : [],
    });
  }

  const internalZone = () =>
    Option.getOrUndefined(Arr.findFirst([...zones.values()], (zone) => zone.name === "Internal"));

  /** Adds networks to a zone (none: to no zone), taking them out of every other. */
  const attach = (zoneId: string | undefined, networkIds: ReadonlyArray<string>) => {
    for (const zone of zones.values()) {
      const others = Arr.filter(zone.networkIds, (id) => !Arr.contains(networkIds, id));
      const wanted = zone.id === zoneId ? Arr.dedupe([...others, ...networkIds]) : others;
      if (
        wanted.length !== zone.networkIds.length ||
        !Arr.every(wanted, (id) => Arr.contains(zone.networkIds, id))
      ) {
        zones.set(zone.id, { ...zone, networkIds: wanted });
      }
    }
  };

  const table = <Spec>(
    kind: Kind,
    store: Map<string, Stored<Spec>>,
    rules: Rules<Spec>,
  ): Table<Spec> => {
    const save = (spec: Spec, current: Stored<Spec> | undefined): Outcome<Stored<Spec>> => {
      const checked = rules.check(spec, current);
      if (!checked.ok) return checked;
      const stored: Stored<Spec> = {
        ...spec,
        id: current?.id ?? newId(),
        system: current?.system ?? false,
      };
      store.set(stored.id, stored);
      rules.saved(stored, current === undefined);
      return ok(stored);
    };
    return {
      list: () => ok([...store.values()]),
      create: (spec) => save(spec, undefined),
      update: (id, spec) => {
        const current = store.get(id);
        return current === undefined ? refuse("NotFound", `no ${kind} ${id}`) : save(spec, current);
      },
      remove: (id) => {
        const current = store.get(id);
        if (current === undefined) return refuse("NotFound", `no ${kind} ${id}`);
        if (current.system) return refuse("BadRequest", `${kind} ${id} is built in`);
        const removable = rules.removable(current);
        if (!removable.ok) return removable;
        store.delete(id);
        rules.removed(current);
        return ok(undefined);
      },
    };
  };

  const networkTable = table("networks", networks, {
    check: (spec, current) => {
      if (!Num.between(spec.vlan, { minimum: 1, maximum: 4009 }))
        return refuse("BadRequest", `invalid VLAN ${spec.vlan}`);
      for (const other of networks.values()) {
        if (other.id === current?.id) continue;
        if (same(other.name, spec.name)) {
          return refuse("Conflict", `a network named ${spec.name} exists`);
        }
        if (other.vlan === spec.vlan) {
          return refuse("Conflict", `VLAN ${spec.vlan} is used by ${other.name}`);
        }
      }
      return ok(undefined);
    },
    removable: always,
    // A new network goes to Internal.
    saved: (stored, created) => {
      const internal = internalZone();
      if (created && internal !== undefined) attach(internal.id, [stored.id]);
    },
    removed: (current) => attach(undefined, [current.id]),
  });

  const zoneTable = table("zones", zones, {
    check: (spec, current) => {
      if (current?.system === true && current.name !== spec.name) {
        return refuse("BadRequest", `the built-in zone ${current.name} can't be renamed`);
      }
      for (const other of zones.values()) {
        if (other.id !== current?.id && same(other.name, spec.name)) {
          return refuse("Conflict", `a zone named ${spec.name} exists`);
        }
      }
      const missing = Arr.filter(spec.networkIds, (networkId) => !networks.has(networkId));
      return missing.length > 0
        ? refuse("BadRequest", `no network ${Arr.join(missing, ", ")}`)
        : ok(undefined);
    },
    removable: (current) =>
      Arr.some(
        [...policies.values()],
        (policy) => policy.source.zoneId === current.id || policy.destination.zoneId === current.id,
      )
        ? refuse("Conflict", `zone ${current.id} is used by a policy`)
        : ok(undefined),
    saved: (stored) => attach(stored.id, stored.networkIds),
    // Its networks go back to Internal, as the router does.
    removed: (current) => {
      const internal = internalZone();
      if (internal !== undefined) attach(internal.id, current.networkIds);
    },
  });

  const policyTable = table("policies", policies, {
    check: (spec) => {
      for (const zoneId of [spec.source.zoneId, spec.destination.zoneId]) {
        if (!zones.has(zoneId)) return refuse("BadRequest", `no firewall zone ${zoneId}`);
      }
      return ok(undefined);
    },
    removable: always,
    saved: nothing,
    removed: nothing,
  });

  const clientTable = table("clients", clients, {
    check: (spec, current) => {
      for (const other of clients.values()) {
        if (other.id !== current?.id && other.mac === spec.mac) {
          return refuse("Conflict", "api.err.MacUsed");
        }
      }
      return spec.networkId !== undefined && !networks.has(spec.networkId)
        ? refuse("BadRequest", `no network ${spec.networkId}`)
        : ok(undefined);
    },
    removable: always,
    saved: nothing,
    removed: nothing,
  });

  const devices = new Map<string, Device>();
  const deviceTable: Devices = {
    add: (mac, ports) => {
      const device: Device = {
        id: newId(),
        mac: Str.toLowerCase(mac),
        ports,
        overrides: new Map(),
      };
      devices.set(device.mac, device);
      return device;
    },
    list: () => ok([...devices.values()]),
    get: (mac) => {
      const device = devices.get(mac);
      return device === undefined ? refuse("NotFound", "api.err.UnknownDevice") : ok(device);
    },
    setOverrides: (mac, overrides) => {
      const device = devices.get(mac);
      if (device === undefined) return refuse("NotFound", "api.err.UnknownDevice");
      for (const [index, settings] of overrides) {
        if (!Number.isInteger(index) || index < 1 || index > device.ports) {
          return refuse("BadRequest", `device ${mac} has no port ${index}`);
        }
        if (unchanged(device.overrides.get(index), settings)) continue;
        const network = settings.nativeNetworkId;
        if (network !== undefined && !networks.has(network)) {
          return refuse("BadRequest", `no network ${network}`);
        }
      }
      const updated: Device = { ...device, overrides: new Map(overrides) };
      devices.set(mac, updated);
      return ok(updated);
    },
  };

  return {
    networks: networkTable,
    zones: zoneTable,
    policies: policyTable,
    clients: clientTable,
    devices: deviceTable,
  };
};
