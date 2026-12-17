// The router's Integration and classic APIs over HTTPS on 127.0.0.1, in front of the in-memory router
// (src/providers/UniFi/Fake.ts), so the live client runs the same scenarios as the local one.
import * as Arr from "effect/Array";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Process from "../../../src/lib/Process.ts";
import { Fake } from "../../../src/providers/UniFi/index.ts";
import type {
  ClientSpec,
  NetworkSpec,
  PolicySpec,
  PortSettings,
  Stored,
  ZoneSpec,
} from "../../../src/providers/UniFi/Router.ts";

export interface Certificate {
  /** PEM. */
  readonly certificate: string;
  readonly key: string;
}

/** A self-signed certificate for `unifi.local`, as the router's is, with a new key each time. */
export const makeCertificate = Effect.fn("UniFiStub.makeCertificate")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "iae-unifi-stub-" });
  const certificate = path.join(directory, "cert.pem");
  const key = path.join(directory, "key.pem");
  yield* Process.run("openssl", [
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:P-256",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=unifi.local",
    "-addext",
    "subjectAltName=DNS:unifi.local",
    "-keyout",
    key,
    "-out",
    certificate,
  ]);
  const made: Certificate = {
    certificate: yield* fs.readFileString(certificate),
    key: yield* fs.readFileString(key),
  };
  return made;
});

export interface Stub {
  /** `https://127.0.0.1:<port>`. */
  readonly url: string;
  readonly apiKey: string;
  readonly username: string;
  readonly password: string;
  /** Every request's method and path, in order. */
  readonly requests: ReadonlyArray<string>;
  /** The ids of the policies the router has switched off (the in-memory router has no such setting). */
  readonly disabledPolicies: Set<string>;
  /** Answers the next `count` Integration API requests with 503, as a router that is busy restarting. */
  readonly unavailable: (count: number) => void;
  /**
   * The fields of each port override the in-memory router has no setting for (PoE, speed, ...), by `<mac>/<port>`:
   * kept from the last write, as the router keeps what it is sent.
   */
  readonly portExtras: Map<string, Readonly<Record<string, unknown>>>;
  /** The devices, by MAC, whose port numbers the stub sends as strings of digits. */
  readonly textIndices: Set<string>;
  /** The devices, by MAC, that answer a write and keep nothing of it. */
  readonly forgetful: Set<string>;
  /**
   * The devices, by MAC, that are still provisioning at the first read after a write, as a real one is: the provider
   * then waits a poll (2 s) for it. Others have taken a write by the time it is read.
   */
  readonly provisioning: Set<string>;
}

const siteId = "88f7af54-98f8-306a-a1c7-c9349722b1f6";
const site = "default";

// Request bodies, as far as the stub reads them.
const DhcpBody = Schema.Struct({
  mode: Schema.String,
  ipAddressRange: Schema.Struct({ start: Schema.String, stop: Schema.String }),
  leaseTimeSeconds: Schema.Finite,
  dnsServerIpAddressesOverride: Schema.String.pipe(Schema.Array, Schema.optional),
  domainName: Schema.optional(Schema.String),
});
const NetworkBody = Schema.Struct({
  name: Schema.String,
  vlanId: Schema.Finite,
  mdnsForwardingEnabled: Schema.optional(Schema.Boolean),
  ipv4Configuration: Schema.Struct({
    hostIpAddress: Schema.String,
    prefixLength: Schema.Finite,
    dhcpConfiguration: Schema.optional(DhcpBody),
  }),
});
const ZoneBody = Schema.Struct({ name: Schema.String, networkIds: Schema.Array(Schema.String) });
const IpFilter = Schema.Struct({
  type: Schema.String,
  items: Schema.Array(
    Schema.Struct({ type: Schema.String, value: Schema.optional(Schema.String) }),
  ),
});
const PortFilter = Schema.Struct({
  type: Schema.String,
  items: Schema.Array(
    Schema.Struct({ type: Schema.String, value: Schema.optional(Schema.Finite) }),
  ),
});
const TrafficFilter = Schema.Struct({
  type: Schema.String,
  ipAddressFilter: Schema.optional(IpFilter),
  portFilter: Schema.optional(PortFilter),
});
const Endpoint = Schema.Struct({
  zoneId: Schema.String,
  trafficFilter: Schema.optional(TrafficFilter),
});
const PolicyBody = Schema.Struct({
  name: Schema.String,
  enabled: Schema.Boolean,
  action: Schema.Struct({
    type: Schema.String,
    allowReturnTraffic: Schema.optional(Schema.Boolean),
  }),
  ipProtocolScope: Schema.Struct({
    ipVersion: Schema.String,
    protocolFilter: Schema.optional(
      Schema.Struct({ type: Schema.String, protocolNumber: Schema.optional(Schema.Finite) }),
    ),
  }),
  source: Endpoint,
  destination: Endpoint,
});
const ClientBody = Schema.Struct({
  mac: Schema.String,
  name: Schema.optional(Schema.String),
  use_fixedip: Schema.optional(Schema.Boolean),
  fixed_ip: Schema.optional(Schema.String),
  network_id: Schema.optional(Schema.String),
});
const DeviceBody = Schema.Struct({
  port_overrides: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
});
const LoginBody = Schema.Struct({ username: Schema.String, password: Schema.String });

const metadata = (system: boolean) => ({ origin: system ? "SYSTEM_DEFINED" : "USER_DEFINED" });

const networkJson = (network: Stored<NetworkSpec>, zoneId: string | undefined) => ({
  id: network.id,
  name: network.name,
  vlanId: network.vlan,
  default: network.system,
  enabled: true,
  management: "GATEWAY",
  metadata: metadata(network.system),
  cellularBackupEnabled: false,
  internetAccessEnabled: true,
  isolationEnabled: false,
  mdnsForwardingEnabled: network.mdns,
  ...(zoneId === undefined ? {} : { zoneId }),
  ipv4Configuration: {
    autoScaleEnabled: false,
    hostIpAddress: network.gateway,
    prefixLength: network.prefixLength,
    ...(network.dhcp === undefined
      ? {}
      : {
          dhcpConfiguration: {
            mode: "SERVER",
            ipAddressRange: { start: network.dhcp.start, stop: network.dhcp.stop },
            leaseTimeSeconds: network.dhcp.leaseSeconds,
            pingConflictDetectionEnabled: true,
            ...(network.dhcp.dnsServers.length === 0
              ? {}
              : { dnsServerIpAddressesOverride: network.dhcp.dnsServers }),
            ...(network.dhcp.domain === undefined ? {} : { domainName: network.dhcp.domain }),
          },
        }),
  },
});

const networkOf = (body: typeof NetworkBody.Type): NetworkSpec => {
  const dhcp = body.ipv4Configuration.dhcpConfiguration;
  return {
    name: body.name,
    vlan: body.vlanId,
    gateway: body.ipv4Configuration.hostIpAddress,
    prefixLength: body.ipv4Configuration.prefixLength,
    dhcp:
      dhcp === undefined || dhcp.mode !== "SERVER"
        ? undefined
        : {
            start: dhcp.ipAddressRange.start,
            stop: dhcp.ipAddressRange.stop,
            leaseSeconds: dhcp.leaseTimeSeconds,
            dnsServers: dhcp.dnsServerIpAddressesOverride ?? [],
            domain: dhcp.domainName,
          },
    mdns: body.mdnsForwardingEnabled ?? false,
  };
};

const zoneJson = (zone: Stored<ZoneSpec>) => ({
  id: zone.id,
  name: zone.name,
  networkIds: zone.networkIds,
  metadata: metadata(zone.system),
});

const addresses = (filter: typeof TrafficFilter.Type | undefined) =>
  Arr.flatMap(filter?.ipAddressFilter?.items ?? [], (item) =>
    item.type === "IP_ADDRESS" && item.value !== undefined ? [item.value] : [],
  );

const ports = (filter: typeof TrafficFilter.Type | undefined) =>
  Arr.flatMap(filter?.portFilter?.items ?? [], (item) =>
    item.type === "PORT_NUMBER" && item.value !== undefined ? [item.value] : [],
  );

const policyOf = (body: typeof PolicyBody.Type): PolicySpec => {
  const number = body.ipProtocolScope.protocolFilter?.protocolNumber;
  return {
    name: body.name,
    action: body.action.type === "ALLOW" ? "allow" : "block",
    allowReturnTraffic: body.action.allowReturnTraffic ?? false,
    protocol: number === 6 ? "tcp" : number === 17 ? "udp" : "all",
    source: { zoneId: body.source.zoneId, addresses: addresses(body.source.trafficFilter) },
    destination: {
      zoneId: body.destination.zoneId,
      addresses: addresses(body.destination.trafficFilter),
      ports: ports(body.destination.trafficFilter),
    },
  };
};

const ipJson = (values: ReadonlyArray<string>) => ({
  type: "IP_ADDRESSES",
  matchOpposite: false,
  items: Arr.map(values, (value) => ({ type: "IP_ADDRESS", value })),
});

const portJson = (values: ReadonlyArray<number>) => ({
  type: "PORTS",
  matchOpposite: false,
  items: Arr.map(values, (value) => ({ type: "PORT_NUMBER", value })),
});

const policyJson = (policy: Stored<PolicySpec>, index: number, enabled: boolean) => {
  const destination = policy.destination;
  const destinationFilter =
    destination.addresses.length > 0
      ? {
          type: "IP_ADDRESS",
          ipAddressFilter: ipJson(destination.addresses),
          ...(destination.ports.length > 0 ? { portFilter: portJson(destination.ports) } : {}),
        }
      : destination.ports.length > 0
        ? { type: "PORT", portFilter: portJson(destination.ports) }
        : undefined;
  const v4 = policy.source.addresses.length > 0 || destination.addresses.length > 0;
  return {
    id: policy.id,
    index,
    name: policy.name,
    enabled,
    loggingEnabled: false,
    reportFlowEnabled: true,
    metadata: metadata(policy.system),
    action:
      policy.action === "allow"
        ? { type: "ALLOW", allowReturnTraffic: policy.allowReturnTraffic }
        : { type: "BLOCK" },
    ipProtocolScope: {
      ipVersion: v4 ? "IPV4" : "IPV4_AND_IPV6",
      ...(policy.protocol === "all"
        ? {}
        : {
            protocolFilter: {
              type: "PROTOCOL_NUMBER",
              matchOpposite: false,
              protocolNumber: policy.protocol === "tcp" ? 6 : 17,
            },
          }),
    },
    source: {
      zoneId: policy.source.zoneId,
      ...(policy.source.addresses.length > 0
        ? {
            trafficFilter: { type: "IP_ADDRESS", ipAddressFilter: ipJson(policy.source.addresses) },
          }
        : {}),
    },
    destination: {
      zoneId: destination.zoneId,
      ...(destinationFilter === undefined ? {} : { trafficFilter: destinationFilter }),
    },
  };
};

/**
 * A network's id in the classic API: never its Integration API id, as on the router, so a client given the one where
 * the other belongs is refused.
 */
const classicNetworkId = (networkId: string) => `classic-${networkId}`;

const clientJson = (client: Stored<ClientSpec>) => ({
  _id: client.id,
  mac: client.mac,
  site_id: siteId,
  ...(client.name === "" ? {} : { name: client.name }),
  use_fixedip: client.fixedIp !== undefined,
  ...(client.fixedIp === undefined ? {} : { fixed_ip: client.fixedIp }),
  ...(client.networkId === undefined ? {} : { network_id: classicNetworkId(client.networkId) }),
});

/** The client the body describes; `undefined` when it names a network the classic API has no such id for. */
const clientOf = (body: typeof ClientBody.Type): ClientSpec | undefined => {
  const fixed = body.use_fixedip === true && body.fixed_ip !== undefined && body.fixed_ip !== "";
  const network = fixed ? (body.network_id ?? "") : "";
  if (network !== "" && !Str.startsWith("classic-")(network)) return undefined;
  return {
    mac: Str.toLowerCase(body.mac),
    name: body.name ?? "",
    fixedIp: fixed ? body.fixed_ip : undefined,
    networkId: network === "" ? undefined : Str.slice("classic-".length)(network),
  };
};

/** The override fields of a port the in-memory router keeps, by their classic API names. */
const portFields = [
  "name",
  "native_networkconf_id",
  "forward",
  "tagged_vlan_mgmt",
  "setting_preference",
];

/** `{ field: value }`, or nothing for no value. */
const field = (name: string, value: string | undefined) =>
  value === undefined ? {} : { [name]: value };

/** A device as `stat/device` shows it, its overrides with what else they hold. */
const deviceJson = (
  device: Fake.Device,
  state: number,
  extras: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
  /** Port numbers as strings of digits, as some controllers send them. */
  textIndices: boolean,
) => ({
  _id: device.id,
  mac: device.mac,
  type: "usw",
  state,
  port_table: Arr.makeBy(device.ports, (index) => ({
    port_idx: textIndices ? String(index + 1) : index + 1,
    up: true,
  })),
  port_overrides: Arr.map([...device.overrides], ([index, settings]) => ({
    ...extras.get(`${device.mac}/${index}`),
    port_idx: textIndices ? String(index) : index,
    ...field("name", settings.name),
    ...field(
      "native_networkconf_id",
      settings.nativeNetworkId === undefined
        ? undefined
        : classicNetworkId(settings.nativeNetworkId),
    ),
    ...field("forward", settings.forward),
    ...field("tagged_vlan_mgmt", settings.taggedVlanMgmt),
    ...field("setting_preference", settings.settingPreference),
  })),
});

/**
 * A port override the PUT sends: its settings, and what else it holds. `undefined` when it has no port number, or
 * names a network the classic API has no such id for.
 */
const overrideOf = (override: Readonly<Record<string, unknown>>) => {
  const { port_idx: sent, ...rest } = override;
  const index =
    typeof sent === "number"
      ? sent
      : typeof sent === "string" && /^\d+$/.test(sent)
        ? Number(sent)
        : undefined;
  if (index === undefined) return undefined;
  const text = (name: string) => {
    const value = rest[name];
    return typeof value === "string" ? value : undefined;
  };
  const network = text("native_networkconf_id");
  if (network !== undefined && !Str.startsWith("classic-")(network)) return undefined;
  const settings: PortSettings = {
    name: text("name"),
    nativeNetworkId: network === undefined ? undefined : Str.slice("classic-".length)(network),
    forward: text("forward"),
    taggedVlanMgmt: text("tagged_vlan_mgmt"),
    settingPreference: text("setting_preference"),
  };
  const extras = Record.filter(rest, (_, name) => !Arr.contains(portFields, name));
  return { index, settings, extras };
};

const statusCodes = { Forbidden: 403, NotFound: 404, Conflict: 409, BadRequest: 400 } as const;

/** The Integration API's error answer. */
const integrationError = (status: number, statusName: string, message: string, path: string) =>
  Response.json(
    {
      code: `api.err.${statusName}`,
      message,
      statusCode: status,
      statusName,
      requestId: "00000000-0000-0000-0000-000000000000",
      requestPath: path,
      timestamp: "2026-01-01T00:00:00Z",
    },
    { status },
  );

/** The classic API's answer: its envelope. */
const classicAnswer = (status: number, data: ReadonlyArray<unknown>, message?: string) =>
  Response.json(
    { meta: message === undefined ? { rc: "ok" } : { rc: "error", msg: message }, data },
    { status },
  );

const page = (items: ReadonlyArray<unknown>, url: URL) => {
  const offset = Number(url.searchParams.get("offset") ?? "0");
  const limit = Number(url.searchParams.get("limit") ?? "25");
  const data = Arr.take(Arr.drop(items, offset), limit);
  return Response.json({ offset, limit, count: data.length, totalCount: items.length, data });
};

const notFound = (message: string): Fake.Outcome<never> => ({
  ok: false,
  refusal: { status: "NotFound", message },
});

const zoneOfNetwork = (router: Fake.FakeRouter, networkId: string) => {
  const zones = router.zones.list();
  return zones.ok
    ? Arr.findFirst(zones.value, (zone) => Arr.contains(zone.networkIds, networkId)).pipe(
        Option.map((zone) => zone.id),
        Option.getOrUndefined,
      )
    : undefined;
};

/** A token nobody else has. */
const token = (prefix: string) => Effect.sync(() => `${prefix}-${SecureRandom.uuidV4Unsafe()}`);

/**
 * Serves `router` on 127.0.0.1 with `certificate` for the enclosing scope. Requests need the stub's API key
 * (Integration API) or a session from its login (classic API), as the router's do.
 */
export const serve = Effect.fn("UniFiStub.serve")(function* (
  router: Fake.FakeRouter,
  certificate: Certificate,
) {
  const apiKey = yield* token("key");
  const username = "infra-as-effect";
  const password = yield* token("pw");
  const sessions = new Map<string, string>();
  const requests: Array<string> = [];
  const disabledPolicies = new Set<string>();
  const portExtras = new Map<string, Readonly<Record<string, unknown>>>();
  const textIndices = new Set<string>();
  const forgetful = new Set<string>();
  const provisioning = new Set<string>();
  const provisioningNext = new Set<string>();
  let unavailable = 0;

  const withZone = (network: Stored<NetworkSpec>) =>
    networkJson(network, zoneOfNetwork(router, network.id));

  const handle = Effect.fnUntraced(function* (request: Request) {
    const url = new URL(request.url);
    const path = url.pathname;
    requests.push(`${request.method} ${path}`);
    const json = <A>(schema: Schema.Codec<A, unknown>) =>
      Effect.promise((): Promise<unknown> => request.json()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(schema)),
      );

    // The classic API: login, then clients.
    if (path === "/api/auth/login" && request.method === "POST") {
      const login = yield* json(LoginBody);
      if (login.username !== username || login.password !== password) {
        return Response.json(
          { code: "AUTHENTICATION_FAILED_INVALID_CREDENTIALS" },
          { status: 401 },
        );
      }
      const session = yield* token("session");
      const csrf = yield* token("csrf");
      sessions.set(session, csrf);
      return Response.json(
        { username },
        {
          headers: {
            "set-cookie": `TOKEN=${session}; path=/; samesite=strict; secure; httponly`,
            "x-csrf-token": csrf,
          },
        },
      );
    }
    const classicBase = `/proxy/network/api/s/${site}/`;
    const classicRest = `${classicBase}rest/`;
    const classicPrefix = `${classicRest}user`;
    if (Str.startsWith(classicBase)(path)) {
      const session = /(?:^|;\s*)TOKEN=([^;]+)/.exec(request.headers.get("cookie") ?? "")?.[1];
      const csrf = session === undefined ? undefined : sessions.get(session);
      if (csrf === undefined) return classicAnswer(401, [], "api.err.LoginRequired");
      if (request.method !== "GET" && request.headers.get("x-csrf-token") !== csrf) {
        return classicAnswer(403, [], "api.err.InvalidCsrfToken");
      }
      if (path === `${classicRest}networkconf` && request.method === "GET") {
        const networks = router.networks.list();
        return networks.ok
          ? classicAnswer(
              200,
              Arr.map(networks.value, (network) => ({
                _id: classicNetworkId(network.id),
                name: network.name,
              })),
            )
          : classicAnswer(statusCodes[networks.refusal.status], [], networks.refusal.message);
      }
      // Devices: one by MAC address, and a write of a device's port overrides, the whole list.
      const statDevice = `${classicBase}stat/device/`;
      if (Str.startsWith(statDevice)(path) && request.method === "GET") {
        const mac = Str.toLowerCase(Str.slice(statDevice.length)(path));
        const found = router.devices.get(mac);
        if (!found.ok) {
          return found.refusal.status === "NotFound"
            ? classicAnswer(400, [], "api.err.UnknownDevice")
            : classicAnswer(statusCodes[found.refusal.status], [], found.refusal.message);
        }
        // Provisioning a write, the first time it is asked after one.
        const state = provisioningNext.delete(mac) ? 5 : 1;
        return classicAnswer(200, [
          deviceJson(found.value, state, portExtras, textIndices.has(mac)),
        ]);
      }
      const restDevice = `${classicRest}device/`;
      if (Str.startsWith(restDevice)(path) && request.method === "PUT") {
        const id = Str.slice(restDevice.length)(path);
        const listed = router.devices.list();
        if (!listed.ok) {
          return classicAnswer(statusCodes[listed.refusal.status], [], listed.refusal.message);
        }
        const device = Arr.findFirst(listed.value, (item) => item.id === id).pipe(
          Option.getOrUndefined,
        );
        if (device === undefined) return classicAnswer(400, [], "api.err.UnknownDevice");
        const body = yield* json(DeviceBody);
        const overrides = Arr.map(body.port_overrides, overrideOf);
        if (!Arr.every(overrides, (override) => override !== undefined)) {
          return classicAnswer(400, [], "api.err.InvalidPayload");
        }
        // One override per port.
        const indices = Arr.map(overrides, (override) => override.index);
        if (Arr.dedupe(indices).length !== indices.length) {
          return classicAnswer(400, [], "api.err.InvalidPayload");
        }
        if (provisioning.has(device.mac)) provisioningNext.add(device.mac);
        if (forgetful.has(device.mac)) {
          return classicAnswer(200, [
            deviceJson(device, 5, portExtras, textIndices.has(device.mac)),
          ]);
        }
        const written = router.devices.setOverrides(
          device.mac,
          new Map(Arr.map(overrides, (override) => [override.index, override.settings] as const)),
        );
        if (!written.ok) {
          return classicAnswer(statusCodes[written.refusal.status], [], written.refusal.message);
        }
        for (const key of portExtras.keys()) {
          if (Str.startsWith(`${device.mac}/`)(key)) portExtras.delete(key);
        }
        for (const override of overrides) {
          portExtras.set(`${device.mac}/${override.index}`, override.extras);
        }
        return classicAnswer(200, [
          deviceJson(written.value, 5, portExtras, textIndices.has(device.mac)),
        ]);
      }
      if (path !== classicPrefix && !Str.startsWith(`${classicPrefix}/`)(path)) {
        return classicAnswer(404, [], "api.err.NotFound");
      }
      const id = Str.slice(classicPrefix.length + 1)(path);
      if (request.method === "GET") {
        const listed = router.clients.list();
        return listed.ok
          ? classicAnswer(200, Arr.map(listed.value, clientJson))
          : classicAnswer(statusCodes[listed.refusal.status], [], listed.refusal.message);
      }
      const decoded = yield* json(ClientBody);
      const body = clientOf(decoded);
      if (body === undefined) return classicAnswer(400, [], "api.err.InvalidNetworkId");
      const outcome =
        request.method === "POST" ? router.clients.create(body) : router.clients.update(id, body);
      if (!outcome.ok) {
        // The classic API answers a taken MAC address with 400 and api.err.MacUsed.
        const status =
          outcome.refusal.status === "Conflict" ? 400 : statusCodes[outcome.refusal.status];
        return classicAnswer(status, [], outcome.refusal.message);
      }
      return classicAnswer(200, [clientJson(outcome.value)]);
    }

    // The Integration API.
    const prefix = "/proxy/network/integration/v1";
    if (!Str.startsWith(prefix)(path)) {
      return integrationError(404, "NotFound", "no such path", path);
    }
    if (request.headers.get("x-api-key") !== apiKey) {
      return integrationError(401, "Unauthorized", "invalid API key", path);
    }
    if (unavailable > 0) {
      unavailable -= 1;
      return integrationError(503, "ServiceUnavailable", "restarting", path);
    }
    const parts = Arr.filter(Str.split("/")(Str.slice(prefix.length)(path)), Str.isNonEmpty);
    if (parts.length === 1 && parts[0] === "sites") {
      return page([{ id: siteId, internalReference: site, name: "Default" }], url);
    }
    if (parts[0] !== "sites" || parts[1] !== siteId) {
      return integrationError(404, "NotFound", "no such site", path);
    }
    const resource = Arr.drop(parts, 2);
    const failed = (refusal: Fake.Refusal) =>
      integrationError(statusCodes[refusal.status], refusal.status, refusal.message, path);
    const answer = <A>(outcome: Fake.Outcome<A>, encode: (value: A) => unknown) =>
      outcome.ok ? Response.json(encode(outcome.value)) : failed(outcome.refusal);
    const removed = (outcome: Fake.Outcome<void>) =>
      outcome.ok ? Response.json({}) : failed(outcome.refusal);

    if (resource[0] === "networks") {
      const id = resource[1];
      const listed = router.networks.list();
      if (!listed.ok) return failed(listed.refusal);
      if (id === undefined && request.method === "GET") {
        return page(
          Arr.map(listed.value, (network) => {
            const { ipv4Configuration: _, ...overview } = withZone(network);
            return overview;
          }),
          url,
        );
      }
      if (id === undefined) {
        const body = yield* json(NetworkBody);
        return answer(router.networks.create(networkOf(body)), withZone);
      }
      if (request.method === "GET") {
        return answer(
          Option.match(
            Arr.findFirst(listed.value, (network) => network.id === id),
            {
              onNone: () => notFound(`no network ${id}`),
              onSome: (found): Fake.Outcome<Stored<NetworkSpec>> => ({ ok: true, value: found }),
            },
          ),
          withZone,
        );
      }
      if (request.method !== "PUT") return removed(router.networks.remove(id));
      const body = yield* json(NetworkBody);
      return answer(router.networks.update(id, networkOf(body)), withZone);
    }

    if (resource[0] === "firewall" && resource[1] === "zones") {
      const id = resource[2];
      if (id === undefined && request.method === "GET") {
        const listed = router.zones.list();
        return listed.ok ? page(Arr.map(listed.value, zoneJson), url) : failed(listed.refusal);
      }
      if (id !== undefined && request.method !== "PUT") return removed(router.zones.remove(id));
      const body = yield* json(ZoneBody);
      return answer(
        id === undefined ? router.zones.create(body) : router.zones.update(id, body),
        zoneJson,
      );
    }

    if (resource[0] === "firewall" && resource[1] === "policies") {
      const id = resource[2];
      const listed = router.policies.list();
      if (!listed.ok) return failed(listed.refusal);
      const indexed = (policy: Stored<PolicySpec>) =>
        policyJson(
          policy,
          Arr.findFirstIndex(listed.value, (item) => item.id === policy.id).pipe(
            Option.getOrElse(() => listed.value.length),
          ),
          !disabledPolicies.has(policy.id),
        );
      if (id === undefined && request.method === "GET") {
        return page(Arr.map(listed.value, indexed), url);
      }
      if (id !== undefined && request.method === "GET") {
        return Option.match(
          Arr.findFirst(listed.value, (policy) => policy.id === id),
          {
            onNone: () => integrationError(404, "NotFound", `no policy ${id}`, path),
            onSome: (found) => Response.json(indexed(found)),
          },
        );
      }
      if (id !== undefined && request.method !== "PUT") {
        return removed(router.policies.remove(id));
      }
      const decoded = yield* json(PolicyBody);
      const body = policyOf(decoded);
      const outcome =
        id === undefined ? router.policies.create(body) : router.policies.update(id, body);
      if (outcome.ok) {
        if (decoded.enabled) disabledPolicies.delete(outcome.value.id);
        else disabledPolicies.add(outcome.value.id);
      }
      return answer(outcome, indexed);
    }

    return integrationError(404, "NotFound", "no such path", path);
  });

  const context = yield* Effect.context();
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        tls: { cert: certificate.certificate, key: certificate.key },
        fetch: (request) =>
          Effect.runPromiseWith(context)(
            handle(request).pipe(
              Effect.catch((error) =>
                Effect.succeed(
                  integrationError(400, "BadRequest", String(error), new URL(request.url).pathname),
                ),
              ),
            ),
          ),
      }),
    ),
    (running) => Effect.promise(() => running.stop(true)),
  );
  const stub: Stub = {
    url: `https://127.0.0.1:${server.port}`,
    apiKey,
    username,
    password,
    requests,
    disabledPolicies,
    unavailable: (count) => {
      unavailable = count;
    },
    portExtras,
    textIndices,
    forgetful,
    provisioning,
  };
  return stub;
});
