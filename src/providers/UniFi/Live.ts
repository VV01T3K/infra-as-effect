// Networks, zones and policies through the Integration API; clients and switch ports through the classic API, since
// the Integration API can set neither a fixed address nor a port's networks. Both trust only the pinned certificate (Pin.ts).
import * as Unifi from "@distilled.cloud/unifi";
import { type Policy, Retry } from "@distilled.cloud/unifi/Retry";
import * as DeployRetry from "alchemy/DeployRetry";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import { Credentials } from "./Credentials.ts";
import {
  RouterCertificateRefused,
  RouterConflict,
  type RouterError,
  RouterForbidden,
  RouterRequestFailed,
  RouterUnreachable,
} from "./Errors.ts";
import { isCertificateFailure, pinnedFetch } from "./Pin.ts";
import {
  type ClientSpec,
  type Collection,
  type DhcpSpec,
  type EndpointSpec,
  type NetworkSpec,
  type PolicySpec,
  isPort,
  type PortSettings,
  type Ports,
  Router,
  type Stored,
  type ZoneSpec,
} from "./Router.ts";

/** How long one call may take before the router counts as not answering. */
const callTimeout = "30 seconds";

const reasonOf = (error: unknown): string => {
  if (error instanceof Error) {
    const message = Str.trim(error.message);
    return message === "" ? error.name : message;
  }
  return String(error);
};

/** Whether a call failed on the pin: Effect's HTTP client puts the TLS failure under its transport error. */
const isRefusedPin = (error: unknown): boolean =>
  HttpClientError.isHttpClientError(error) &&
  error.reason instanceof HttpClientError.TransportError &&
  isCertificateFailure(error.reason.cause);

/**
 * A call's retries: Alchemy's deploy retries, except a refused pin (refused again on every attempt), and none for a
 * call that is not idempotent: a create sent again after its answer was lost would make a second object.
 */
const retryPolicy = (idempotent: boolean): Policy =>
  idempotent
    ? (lastError) => ({
        ...DeployRetry.policy(lastError),
        while: (error) => DeployRetry.isTransient(error) && !isRefusedPin(error),
      })
    : { while: () => false };

/** Deleting what is gone already is done. */
const ignoreNotFound = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A | undefined, E, R> =>
  effect.pipe(Effect.catchIf(Predicate.isTagged("NotFound"), () => Effect.undefined));

/** What any failed call becomes: one of the router's errors. A refusal of any kind is never "absent". */
const routerError =
  (url: string, operation: string) =>
  (error: unknown): RouterError => {
    if (error instanceof HttpClientError.HttpClientError) {
      if (error.reason instanceof HttpClientError.TransportError) {
        const cause = error.reason.cause;
        return isCertificateFailure(cause)
          ? RouterCertificateRefused.make({ url, reason: reasonOf(cause) })
          : RouterUnreachable.make({ url, operation, reason: reasonOf(cause ?? error) });
      }
      const status = Predicate.hasProperty(error.reason, "response")
        ? error.response?.status
        : undefined;
      if (status === 401 || status === 403)
        return RouterForbidden.make({ operation, reason: reasonOf(error) });
      if (status === 409) return RouterConflict.make({ operation, reason: reasonOf(error) });
      return RouterRequestFailed.make({ operation, reason: reasonOf(error) });
    }
    if (Predicate.isTagged(error, "TimeoutError")) {
      return RouterUnreachable.make({ url, operation, reason: "no answer in time" });
    }
    if (Predicate.isTagged(error, "Forbidden") || Predicate.isTagged(error, "Unauthorized")) {
      return RouterForbidden.make({ operation, reason: reasonOf(error) });
    }
    if (Predicate.isTagged(error, "Conflict")) {
      return RouterConflict.make({ operation, reason: reasonOf(error) });
    }
    return RouterRequestFailed.make({ operation, reason: reasonOf(error) });
  };

// ---------------------------------------------------------------------------------------------------------------
// The Integration API: networks, zones, policies.

type GatewayDetails = Extract<Unifi.NetworkDetails, { management: "GATEWAY" }>;
type GatewayBody = Extract<Unifi.CreateOrUpdateNetwork, { management: "GATEWAY" }>;
type ServerDhcp = Extract<Unifi.GatewayManagedIPv4DHCPConfiguration, { mode: "SERVER" }>;

const dhcpOf = (details: Unifi.NetworkDetails): DhcpSpec | undefined => {
  if (details.management !== "GATEWAY") return undefined;
  const dhcp = details.ipv4Configuration.dhcpConfiguration;
  if (dhcp === undefined || dhcp.mode !== "SERVER") return undefined;
  return {
    start: dhcp.ipAddressRange.start,
    stop: dhcp.ipAddressRange.stop,
    leaseSeconds: dhcp.leaseTimeSeconds,
    dnsServers: dhcp.dnsServerIpAddressesOverride ?? [],
    domain: dhcp.domainName === "" ? undefined : dhcp.domainName,
  };
};

const networkOf = (details: Unifi.NetworkDetails): Stored<NetworkSpec> => ({
  id: details.id,
  system: details.metadata.origin === "SYSTEM_DEFINED" || details.default,
  name: details.name,
  vlan: details.vlanId,
  gateway: details.management === "UNMANAGED" ? "" : details.ipv4Configuration.hostIpAddress,
  prefixLength: details.management === "UNMANAGED" ? 0 : details.ipv4Configuration.prefixLength,
  dhcp: dhcpOf(details),
  mdns: details.management === "GATEWAY" ? details.mdnsForwardingEnabled : false,
});

/**
 * The body that makes the network what `spec` says. Settings the spec has no field for come from `current` (the
 * router's), or the router's own defaults for a new network.
 */
const networkBody = (spec: NetworkSpec, current: GatewayDetails | undefined): GatewayBody => {
  const currentDhcp = current?.ipv4Configuration.dhcpConfiguration;
  const keptDhcp = currentDhcp?.mode === "SERVER" ? currentDhcp : undefined;
  const dhcp: ServerDhcp | undefined =
    spec.dhcp === undefined
      ? undefined
      : {
          ...keptDhcp,
          mode: "SERVER",
          ipAddressRange: { start: spec.dhcp.start, stop: spec.dhcp.stop },
          leaseTimeSeconds: spec.dhcp.leaseSeconds,
          dnsServerIpAddressesOverride:
            spec.dhcp.dnsServers.length === 0 ? undefined : [...spec.dhcp.dnsServers],
          domainName: spec.dhcp.domain,
          pingConflictDetectionEnabled: keptDhcp?.pingConflictDetectionEnabled ?? true,
        };
  return {
    management: "GATEWAY",
    name: spec.name,
    vlanId: spec.vlan,
    enabled: current?.enabled ?? true,
    cellularBackupEnabled: current?.cellularBackupEnabled ?? false,
    internetAccessEnabled: current?.internetAccessEnabled ?? true,
    isolationEnabled: current?.isolationEnabled ?? false,
    mdnsForwardingEnabled: spec.mdns,
    ...(current?.dhcpGuarding === undefined ? {} : { dhcpGuarding: current.dhcpGuarding }),
    ...(current?.ipv6Configuration === undefined
      ? {}
      : { ipv6Configuration: current.ipv6Configuration }),
    ...(current?.zoneId === undefined ? {} : { zoneId: current.zoneId }),
    ipv4Configuration: {
      ...current?.ipv4Configuration,
      autoScaleEnabled: current?.ipv4Configuration.autoScaleEnabled ?? false,
      hostIpAddress: spec.gateway,
      prefixLength: spec.prefixLength,
      dhcpConfiguration: dhcp,
    },
  };
};

const zoneOf = (zone: Unifi.FirewallZone): Stored<ZoneSpec> => ({
  id: zone.id,
  system: zone.metadata.origin === "SYSTEM_DEFINED",
  name: zone.name,
  networkIds: zone.networkIds,
});

const protocolNumbers = { tcp: 6, udp: 17 } as const;

const addressesOf = (filter: Unifi.FirewallPolicyIPAddressFilter): ReadonlyArray<string> =>
  filter.type === "IP_ADDRESSES"
    ? Arr.filterMap(filter.items, (item) =>
        item.type === "IP_ADDRESS" ? Result.succeed(item.value) : Result.failVoid,
      )
    : [];

const portsOf = (filter: Unifi.FirewallPolicyPortFilter | undefined): ReadonlyArray<number> =>
  filter?.type === "PORTS"
    ? Arr.filterMap(filter.items, (item) =>
        item.type === "PORT_NUMBER" ? Result.succeed(item.value) : Result.failVoid,
      )
    : [];

/** What an address filter has that a spec can't say. */
const ipUnmodelled = (filter: Unifi.FirewallPolicyIPAddressFilter): ReadonlyArray<string> =>
  filter.type !== "IP_ADDRESSES"
    ? ["a list of addresses"]
    : [
        ...(filter.matchOpposite ? ["negated addresses"] : []),
        ...(Arr.some(filter.items, (item) => item.type !== "IP_ADDRESS")
          ? ["address ranges or subnets"]
          : []),
      ];

/** What a port filter has that a spec can't say. */
const portUnmodelled = (
  filter: Unifi.FirewallPolicyPortFilter | undefined,
): ReadonlyArray<string> =>
  filter === undefined
    ? []
    : filter.type !== "PORTS"
      ? ["a list of ports"]
      : [
          ...(filter.matchOpposite ? ["negated ports"] : []),
          ...(Arr.some(filter.items, (item) => item.type !== "PORT_NUMBER") ? ["port ranges"] : []),
        ];

/** What the policy has that a spec can't say: it is never the spec's, and an update writes the spec over it. */
const policyUnmodelled = (policy: Unifi.FirewallPolicy): ReadonlyArray<string> => {
  const source = policy.source.trafficFilter;
  const destination = policy.destination.trafficFilter;
  const protocol = policy.ipProtocolScope.protocolFilter;
  // A spec's policy is IPv4 only when it names addresses (policyBody).
  const namesAddresses = source?.type === "IP_ADDRESS" || destination?.type === "IP_ADDRESS";
  return [
    ...(policy.enabled ? [] : ["disabled"]),
    ...(policy.action.type === "REJECT" ? ["rejects instead of blocking"] : []),
    ...(policy.ipProtocolScope.ipVersion === (namesAddresses ? "IPV4" : "IPV4_AND_IPV6")
      ? []
      : [`${policy.ipProtocolScope.ipVersion} only`]),
    ...(policy.connectionStateFilter === undefined || policy.connectionStateFilter.length === 0
      ? []
      : ["a connection state filter"]),
    ...(policy.ipsecFilter === undefined ? [] : ["an IPsec filter"]),
    ...(policy.schedule === undefined ? [] : ["a schedule"]),
    ...(protocol === undefined ||
    (protocol.type === "PROTOCOL_NUMBER" &&
      !protocol.matchOpposite &&
      (protocol.protocolNumber === protocolNumbers.tcp ||
        protocol.protocolNumber === protocolNumbers.udp))
      ? []
      : ["another protocol filter"]),
    ...(source === undefined
      ? []
      : source.type === "IP_ADDRESS"
        ? [
            ...ipUnmodelled(source.ipAddressFilter),
            ...(source.macAddressFilter === undefined ? [] : ["a source MAC address"]),
            ...(source.portFilter === undefined ? [] : ["source ports"]),
          ]
        : [`a source ${Str.toLowerCase(source.type)} filter`]),
    ...(destination === undefined
      ? []
      : destination.type === "IP_ADDRESS"
        ? [...ipUnmodelled(destination.ipAddressFilter), ...portUnmodelled(destination.portFilter)]
        : destination.type === "PORT"
          ? portUnmodelled(destination.portFilter)
          : [`a destination ${Str.toLowerCase(destination.type)} filter`]),
  ];
};

/** A policy as the spec describes it, with what the spec can't say listed in `unmodelled`. */
const policyOf = (policy: Unifi.FirewallPolicy): Stored<PolicySpec> => {
  const source = policy.source.trafficFilter;
  const destination = policy.destination.trafficFilter;
  const filter = policy.ipProtocolScope.protocolFilter;
  const protocol =
    filter?.type === "PROTOCOL_NUMBER"
      ? filter.protocolNumber === protocolNumbers.tcp
        ? "tcp"
        : filter.protocolNumber === protocolNumbers.udp
          ? "udp"
          : "all"
      : "all";
  return {
    id: policy.id,
    system: policy.metadata.origin !== "USER_DEFINED",
    name: policy.name,
    unmodelled: policyUnmodelled(policy),
    action: policy.action.type === "ALLOW" ? "allow" : "block",
    allowReturnTraffic: policy.action.type === "ALLOW" && policy.action.allowReturnTraffic,
    protocol,
    source: {
      zoneId: policy.source.zoneId,
      addresses: source?.type === "IP_ADDRESS" ? addressesOf(source.ipAddressFilter) : [],
    },
    destination: {
      zoneId: policy.destination.zoneId,
      addresses: destination?.type === "IP_ADDRESS" ? addressesOf(destination.ipAddressFilter) : [],
      ports:
        destination?.type === "IP_ADDRESS" || destination?.type === "PORT"
          ? portsOf(destination.portFilter)
          : [],
    },
  };
};

const ipFilter = (addresses: ReadonlyArray<string>): Unifi.FirewallPolicyIPAddressFilter => ({
  type: "IP_ADDRESSES",
  matchOpposite: false,
  items: Arr.map(addresses, (value) => ({ type: "IP_ADDRESS" as const, value })),
});

const portFilter = (ports: ReadonlyArray<number>): Unifi.FirewallPolicyPortFilter => ({
  type: "PORTS",
  matchOpposite: false,
  items: Arr.map(ports, (value) => ({ type: "PORT_NUMBER" as const, value })),
});

const sourceOf = (endpoint: EndpointSpec): Unifi.FirewallPolicySource => ({
  zoneId: endpoint.zoneId,
  ...(endpoint.addresses.length === 0
    ? {}
    : {
        trafficFilter: {
          type: "IP_ADDRESS" as const,
          ipAddressFilter: ipFilter(endpoint.addresses),
        },
      }),
});

const destinationOf = (endpoint: PolicySpec["destination"]): Unifi.FirewallPolicyDestination => {
  const ports = endpoint.ports.length === 0 ? {} : { portFilter: portFilter(endpoint.ports) };
  if (endpoint.addresses.length > 0) {
    return {
      zoneId: endpoint.zoneId,
      trafficFilter: {
        type: "IP_ADDRESS",
        ipAddressFilter: ipFilter(endpoint.addresses),
        ...ports,
      },
    };
  }
  if (endpoint.ports.length > 0) {
    return {
      zoneId: endpoint.zoneId,
      trafficFilter: { type: "PORT", portFilter: portFilter(endpoint.ports) },
    };
  }
  return { zoneId: endpoint.zoneId };
};

/** The policy's fields as the API takes them; IPv4 only when it names addresses (they are IPv4). */
const policyBody = (spec: PolicySpec, current: Unifi.FirewallPolicy | undefined) => {
  const ipv4Only = spec.source.addresses.length > 0 || spec.destination.addresses.length > 0;
  const protocolFilter =
    spec.protocol === "all"
      ? {}
      : {
          protocolFilter: {
            type: "PROTOCOL_NUMBER" as const,
            matchOpposite: false,
            protocolNumber: protocolNumbers[spec.protocol],
          },
        };
  const ipProtocolScope: Unifi.FirewallPolicyIPProtocolScope = ipv4Only
    ? { ipVersion: "IPV4", ...protocolFilter }
    : { ipVersion: "IPV4_AND_IPV6", ...protocolFilter };
  const action: Unifi.FirewallPolicyAction =
    spec.action === "allow"
      ? { type: "ALLOW", allowReturnTraffic: spec.allowReturnTraffic }
      : { type: "BLOCK" };
  return {
    name: spec.name,
    action,
    // A declared policy is one that takes effect.
    enabled: true,
    loggingEnabled: current?.loggingEnabled ?? false,
    ...(current?.description === undefined ? {} : { description: current.description }),
    ipProtocolScope,
    source: sourceOf(spec.source),
    destination: destinationOf(spec.destination),
  };
};

// ---------------------------------------------------------------------------------------------------------------
// The classic API: clients.

const Envelope = Schema.Struct({
  meta: Schema.Struct({ rc: Schema.String, msg: Schema.optional(Schema.String) }),
  data: Schema.Unknown.pipe(Schema.Array, Schema.optional),
});

const ClassicClient = Schema.Struct({
  id: Schema.String,
  mac: Schema.String,
  name: Schema.optional(Schema.String),
  use_fixedip: Schema.optional(Schema.Boolean),
  fixed_ip: Schema.optional(Schema.String),
  network_id: Schema.optional(Schema.String),
}).pipe(Schema.encodeKeys({ id: "_id" }));

/** A network as the classic API knows it: its id there is not its Integration API id. */
const ClassicNetwork = Schema.Struct({ id: Schema.String, name: Schema.String }).pipe(
  Schema.encodeKeys({ id: "_id" }),
);

/** A network's ids in the two APIs, both ways: they share its name. */
interface NetworkIds {
  readonly toClassic: ReadonlyMap<string, string>;
  readonly fromClassic: ReadonlyMap<string, string>;
}

/** The client as the spec says; a network the Integration API doesn't know keeps its classic id, never the spec's. */
const clientOf =
  (ids: NetworkIds) =>
  (client: typeof ClassicClient.Type): Stored<ClientSpec> => {
    const fixed = client.use_fixedip === true && client.fixed_ip !== undefined;
    const network = client.network_id;
    return {
      id: client.id,
      system: false,
      mac: Str.toLowerCase(client.mac),
      name: client.name ?? "",
      fixedIp: fixed ? client.fixed_ip : undefined,
      networkId:
        fixed && network !== undefined ? (ids.fromClassic.get(network) ?? network) : undefined,
    };
  };

const clientBody = (spec: ClientSpec, classicNetwork: string) => ({
  mac: spec.mac,
  name: spec.name,
  use_fixedip: spec.fixedIp !== undefined,
  ...(spec.fixedIp === undefined
    ? { fixed_ip: "", network_id: "" }
    : { fixed_ip: spec.fixedIp, network_id: classicNetwork }),
});

/** The classic API's answer: its envelope's `data`, or the refusal it says. */
const classicData = (operation: string, status: number, body: unknown) =>
  Effect.gen(function* () {
    // A refusal is one whatever its body holds.
    if (status === 401 || status === 403)
      return yield* RouterForbidden.make({ operation, reason: `status ${status}` });
    const envelope = yield* Schema.decodeUnknownEffect(Envelope)(body).pipe(
      Effect.mapError(() =>
        RouterRequestFailed.make({
          operation,
          reason: `answered ${status} without the classic envelope`,
        }),
      ),
    );
    const message = envelope.meta.msg ?? `status ${status}`;
    if (envelope.meta.rc !== "ok" || status >= 300) {
      return yield* message === "api.err.MacUsed"
        ? RouterConflict.make({ operation, reason: message })
        : RouterRequestFailed.make({ operation, reason: message });
    }
    return envelope.data ?? [];
  });

/** The classic id of the spec's network: a network only the Integration API has fails. */
const classicNetworkOf = (operation: string, spec: ClientSpec, ids: NetworkIds) =>
  spec.networkId === undefined
    ? Effect.succeed("")
    : Effect.fromNullishOr(ids.toClassic.get(spec.networkId)).pipe(
        Effect.mapError(() =>
          RouterRequestFailed.make({
            operation,
            reason: `the classic API has no network for ${spec.networkId}`,
          }),
        ),
      );

/** The one client of a classic answer. */
const single = (
  operation: string,
  ids: NetworkIds,
  found: ReadonlyArray<typeof ClassicClient.Type>,
) =>
  Option.match(Arr.head(found), {
    onNone: () =>
      Effect.fail(RouterRequestFailed.make({ operation, reason: "the answer holds no client" })),
    onSome: (client) => Effect.succeed(clientOf(ids)(client)),
  });

// ---------------------------------------------------------------------------------------------------------------
// The classic API: devices and their ports.

/** A port's override as the router has it: every field kept, since a write sends the list back whole. */
const Override = Schema.Record(Schema.String, Schema.Unknown);
type Override = typeof Override.Type;

const ClassicDevice = Schema.Struct({
  id: Schema.String,
  mac: Schema.String,
  state: Schema.Int,
  port_table: Override.pipe(Schema.Array, Schema.optional),
  port_overrides: Override.pipe(Schema.Array, Schema.optional),
}).pipe(Schema.encodeKeys({ id: "_id" }));
type ClassicDevice = typeof ClassicDevice.Type;

/** The device's `state`: taking its configuration (provisioning, adopting), or done with it (connected). */
const deviceStates = { connected: 1, provisioning: 5, adopting: 7 } as const;
/** How long a device may take to provision a change, and how often it is asked. */
const provisionTimeout = "3 minutes";
const provisioning = (device: ClassicDevice) =>
  device.state === deviceStates.provisioning || device.state === deviceStates.adopting;
const provisionPoll = "2 seconds";

const text = (override: Override, key: string) => {
  const value = override[key];
  return typeof value === "string" ? value : undefined;
};

/** An entry's port number: controllers send it as a number or as a string of digits. */
const indexOf = (entry: Override) => {
  const value = entry["port_idx"];
  if (typeof value === "number") return value;
  return typeof value === "string" && /^\d+$/.test(value) ? Number(value) : undefined;
};

const overrideOf = (device: ClassicDevice, index: number) =>
  Arr.findFirst(device.port_overrides ?? [], (override) => indexOf(override) === index).pipe(
    Option.getOrUndefined,
  );

/** The override's settings; a network the Integration API doesn't know keeps its classic id. */
const settingsOf = (ids: NetworkIds, override: Override): PortSettings => {
  const network = text(override, "native_networkconf_id");
  return {
    name: text(override, "name"),
    nativeNetworkId: network === undefined ? undefined : (ids.fromClassic.get(network) ?? network),
    forward: text(override, "forward"),
    taggedVlanMgmt: text(override, "tagged_vlan_mgmt"),
    settingPreference: text(override, "setting_preference"),
  };
};

const portOf = (ids: NetworkIds, device: ClassicDevice, index: number) => {
  const override = overrideOf(device, index);
  return {
    device: Str.toLowerCase(device.mac),
    index,
    settings: override === undefined ? undefined : settingsOf(ids, override),
  };
};

const hasPort = (device: ClassicDevice, index: number) =>
  Arr.some(device.port_table ?? [], (port) => indexOf(port) === index);

// ---------------------------------------------------------------------------------------------------------------

export const LiveRouter: Layer.Layer<Router, never, Credentials> = Layer.effect(
  Router,
  Effect.gen(function* () {
    const credentials = yield* Credentials;
    const scope = yield* Effect.scope;
    // The connection, the HTTP client and the API key: made on the first call, then used by every call.
    const connected = yield* Effect.cached(
      Effect.gen(function* () {
        const connection = yield* credentials;
        const url = Str.replace(/\/+$/, "")(connection.url);
        const services = yield* Layer.buildWithScope(
          Layer.mergeAll(
            FetchHttpClient.layer,
            Unifi.fromApiKey({
              apiKey: connection.apiKey,
              console: Unifi.ConsoleLocation.local(url),
            }),
          ),
          scope,
          // Refused only for an address that is no host: a mistake in the stack's code, not something to handle.
        ).pipe(Effect.orDie);
        return {
          url,
          site: connection.site ?? "default",
          login: connection.login,
          fetch: pinnedFetch(connection.certificate),
          services,
          http: Context.get(services, HttpClient.HttpClient),
        };
      }),
    );

    /**
     * Runs a call on the pinned connection, with the API key; its failure is one of the router's errors. A create
     * (a POST) is not `idempotent`.
     */
    const call = <A>(
      operation: string,
      effect: Effect.Effect<A, unknown, Unifi.ApiKey | Unifi.Console | HttpClient.HttpClient>,
      options: { readonly idempotent: boolean } = { idempotent: true },
    ): Effect.Effect<A, RouterError> =>
      Effect.flatMap(connected, ({ url, services, fetch }) =>
        effect.pipe(
          Effect.timeout(callTimeout),
          Effect.provideService(Retry, retryPolicy(options.idempotent)),
          Effect.provide(services),
          Effect.provideService(FetchHttpClient.Fetch, fetch),
          Effect.mapError(routerError(url, operation)),
        ),
      );

    /** The Integration API's id of the site; its classic name is `site`. */
    const siteId = yield* Effect.cached(
      Effect.gen(function* () {
        const { site } = yield* connected;
        const sites = yield* call(
          "listing the sites",
          Unifi.getSiteOverviewPage.items({}).pipe(Stream.runCollect),
        );
        return yield* Option.match(
          Arr.findFirst(sites, (item) => item.internalReference === site),
          {
            onNone: () =>
              Effect.fail(
                RouterRequestFailed.make({
                  operation: "listing the sites",
                  reason: `no site ${site}`,
                }),
              ),
            onSome: (found) => Effect.succeed(found.id),
          },
        );
      }),
    );

    const gatewayDetails = (siteIdValue: string, networkId: string, name: string) =>
      call(
        `reading network ${name}`,
        Unifi.getNetworkDetails({ siteId: siteIdValue, networkId }),
      ).pipe(
        Effect.filterOrFail(
          (details): details is GatewayDetails => details.management === "GATEWAY",
          (details) =>
            RouterRequestFailed.make({
              operation: `changing network ${name}`,
              reason: `it is managed by a ${Str.toLowerCase(details.management)}, not the gateway`,
            }),
        ),
      );

    const networks: Collection<NetworkSpec> = {
      list: Effect.gen(function* () {
        const id = yield* siteId;
        const overview = yield* call(
          "listing the networks",
          Unifi.getNetworksOverviewPage.items({ siteId: id }).pipe(Stream.runCollect),
        );
        const details = yield* Effect.forEach(
          overview,
          (network) =>
            call(
              `reading network ${network.name}`,
              // Deleted between the two reads (a destroy removes several at once): not there.
              ignoreNotFound(Unifi.getNetworkDetails({ siteId: id, networkId: network.id })),
            ),
          { concurrency: 4 },
        );
        return Arr.map(Arr.filter(details, Predicate.isNotUndefined), networkOf);
      }),
      create: (spec) =>
        Effect.gen(function* () {
          const id = yield* siteId;
          const created = yield* call(
            `creating network ${spec.name}`,
            Unifi.createNetwork({ siteId: id, body: networkBody(spec, undefined) }),
            { idempotent: false },
          );
          return networkOf(created);
        }),
      update: (networkId, spec) =>
        Effect.gen(function* () {
          const id = yield* siteId;
          const current = yield* gatewayDetails(id, networkId, spec.name);
          const updated = yield* call(
            `changing network ${spec.name}`,
            Unifi.updateNetwork({ siteId: id, networkId, body: networkBody(spec, current) }),
          );
          return networkOf(updated);
        }),
      remove: (networkId) =>
        Effect.gen(function* () {
          const id = yield* siteId;
          yield* call(
            `deleting network ${networkId}`,
            ignoreNotFound(Unifi.deleteNetwork({ siteId: id, networkId })),
          );
        }),
    };

    const zones: Collection<ZoneSpec> = {
      list: Effect.gen(function* () {
        const id = yield* siteId;
        const found = yield* call(
          "listing the firewall zones",
          Unifi.getFirewallZones.items({ siteId: id }).pipe(Stream.runCollect),
        );
        return Arr.map(found, zoneOf);
      }),
      create: (spec) =>
        Effect.gen(function* () {
          const id = yield* siteId;
          const created = yield* call(
            `creating firewall zone ${spec.name}`,
            Unifi.createFirewallZone({
              siteId: id,
              name: spec.name,
              networkIds: [...spec.networkIds],
            }),
            { idempotent: false },
          );
          return zoneOf(created);
        }),
      update: (firewallZoneId, spec) =>
        Effect.gen(function* () {
          const id = yield* siteId;
          const updated = yield* call(
            `changing firewall zone ${spec.name}`,
            Unifi.updateFirewallZone({
              siteId: id,
              firewallZoneId,
              name: spec.name,
              networkIds: [...spec.networkIds],
            }),
          );
          return zoneOf(updated);
        }),
      remove: (firewallZoneId) =>
        Effect.gen(function* () {
          const id = yield* siteId;
          yield* call(
            `deleting firewall zone ${firewallZoneId}`,
            ignoreNotFound(Unifi.deleteFirewallZone({ siteId: id, firewallZoneId })),
          );
        }),
    };

    const policies: Collection<PolicySpec> = {
      list: Effect.gen(function* () {
        const id = yield* siteId;
        const found = yield* call(
          "listing the firewall policies",
          Unifi.getFirewallPolicies.items({ siteId: id }).pipe(Stream.runCollect),
        );
        return Arr.map(found, policyOf);
      }),
      create: (spec) =>
        Effect.gen(function* () {
          const id = yield* siteId;
          const created = yield* call(
            `creating firewall policy ${spec.name}`,
            Unifi.createFirewallPolicy({ siteId: id, ...policyBody(spec, undefined) }),
            { idempotent: false },
          );
          return policyOf(created);
        }),
      update: (firewallPolicyId, spec) =>
        Effect.gen(function* () {
          const id = yield* siteId;
          const current = yield* call(
            `reading firewall policy ${spec.name}`,
            Unifi.getFirewallPolicy({ siteId: id, firewallPolicyId }),
          );
          const updated = yield* call(
            `changing firewall policy ${spec.name}`,
            Unifi.updateFirewallPolicy({
              siteId: id,
              firewallPolicyId,
              ...policyBody(spec, current),
            }),
          );
          return policyOf(updated);
        }),
      remove: (firewallPolicyId) =>
        Effect.gen(function* () {
          const id = yield* siteId;
          yield* call(
            `deleting firewall policy ${firewallPolicyId}`,
            ignoreNotFound(Unifi.deleteFirewallPolicy({ siteId: id, firewallPolicyId })),
          );
        }),
    };

    // The classic API: one login session for the layer's life, its cookie and CSRF token on every call.
    const classic = (
      operation: string,
      request: HttpClientRequest.HttpClientRequest,
    ): Effect.Effect<
      { readonly status: number; readonly body: unknown; readonly headers: Record<string, string> },
      RouterError
    > =>
      Effect.flatMap(connected, ({ url, http, fetch }) =>
        http.execute(request).pipe(
          Effect.flatMap((response) =>
            response.json.pipe(
              Effect.orElseSucceed((): unknown => undefined),
              Effect.map((body) => ({ status: response.status, body, headers: response.headers })),
            ),
          ),
          Effect.timeout(callTimeout),
          Effect.provideService(FetchHttpClient.Fetch, fetch),
          Effect.mapError(routerError(url, operation)),
        ),
      );

    const session = yield* Effect.cached(
      Effect.gen(function* () {
        const operation = "logging in";
        const { url, login } = yield* connected;
        const answer = yield* classic(
          operation,
          HttpClientRequest.post(`${url}/api/auth/login`).pipe(
            HttpClientRequest.bodyJsonUnsafe({
              username: login.username,
              password: Redacted.value(login.password),
              remember: false,
            }),
          ),
        );
        if (answer.status === 401 || answer.status === 403)
          return yield* RouterForbidden.make({ operation, reason: `status ${answer.status}` });
        if (answer.status >= 300)
          return yield* RouterRequestFailed.make({ operation, reason: `status ${answer.status}` });
        const token = /(?:^|[,;]\s*)TOKEN=([^;,\s]+)/.exec(answer.headers["set-cookie"] ?? "")?.[1];
        if (token === undefined)
          return yield* RouterRequestFailed.make({
            operation,
            reason: "the answer sets no session cookie",
          });
        return {
          cookie: Redacted.make(`TOKEN=${token}`),
          csrf: answer.headers["x-csrf-token"],
        };
      }),
    );

    const classicCall = <A>(
      operation: string,
      schema: Schema.Codec<A, unknown>,
      method: "GET" | "POST" | "PUT",
      path: string,
      body?: unknown,
    ) =>
      Effect.gen(function* () {
        const { url, site } = yield* connected;
        const { cookie, csrf } = yield* session;
        const base = HttpClientRequest.make(method)(
          `${url}/proxy/network/api/s/${site}/${path}`,
        ).pipe(
          HttpClientRequest.setHeader("cookie", Redacted.value(cookie)),
          csrf === undefined
            ? (request) => request
            : HttpClientRequest.setHeader("x-csrf-token", csrf),
        );
        const request = body === undefined ? base : HttpClientRequest.bodyJsonUnsafe(base, body);
        const answer = yield* classic(operation, request);
        const data = yield* classicData(operation, answer.status, answer.body);
        return yield* Schema.decodeEffect(Schema.Array(schema))(data).pipe(
          Effect.mapError(() =>
            RouterRequestFailed.make({ operation, reason: "the answer is not what was asked" }),
          ),
        );
      });

    /** The networks' ids in both APIs, matched by name. */
    const networkIds = Effect.gen(function* () {
      const id = yield* siteId;
      const integration = yield* call(
        "listing the networks",
        Unifi.getNetworksOverviewPage.items({ siteId: id }).pipe(Stream.runCollect),
      );
      const classicNetworks = yield* classicCall(
        "listing the classic networks",
        ClassicNetwork,
        "GET",
        "rest/networkconf",
      );
      const pairs = Arr.filterMap(integration, (network) =>
        Option.match(
          Arr.findFirst(classicNetworks, (classicNetwork) => classicNetwork.name === network.name),
          {
            onNone: () => Result.failVoid,
            onSome: (classicNetwork) => Result.succeed([network.id, classicNetwork.id] as const),
          },
        ),
      );
      return {
        toClassic: new Map(pairs),
        fromClassic: new Map(
          Arr.map(pairs, ([integrationId, classicId]) => [classicId, integrationId]),
        ),
      } satisfies NetworkIds;
    });

    /** Writes the client: its network by its classic id. */
    const writeClient = (
      operation: string,
      method: "POST" | "PUT",
      path: string,
      spec: ClientSpec,
    ) =>
      Effect.gen(function* () {
        const ids = yield* networkIds;
        const classicNetwork = yield* classicNetworkOf(operation, spec, ids);
        const found = yield* classicCall(
          operation,
          ClassicClient,
          method,
          path,
          clientBody(spec, classicNetwork),
        );
        return yield* single(operation, ids, found);
      });

    const clients: Router["Service"]["clients"] = {
      list: Effect.gen(function* () {
        const ids = yield* networkIds;
        const found = yield* classicCall("listing the clients", ClassicClient, "GET", "rest/user");
        return Arr.map(found, clientOf(ids));
      }),
      create: (spec) => writeClient(`adding client ${spec.mac}`, "POST", "rest/user", spec),
      update: (id, spec) =>
        writeClient(`changing client ${spec.mac}`, "PUT", `rest/user/${id}`, spec),
    };

    /** The device the router manages with that MAC address; `undefined`: none. */
    const deviceOf = (operation: string, mac: string) =>
      classicCall(operation, ClassicDevice, "GET", `stat/device/${mac}`).pipe(
        Effect.map((found) => Option.getOrUndefined(Arr.head(found))),
        // A device the router doesn't manage: an empty answer, or this refusal.
        Effect.catchIf(
          (error) =>
            Predicate.isTagged(error, "RouterRequestFailed") &&
            error.reason === "api.err.UnknownDevice",
          () => Effect.undefined,
        ),
      );

    /** The device once it has taken its configuration: a write provisions it after answering. */
    const provisioned = (operation: string, mac: string) =>
      deviceOf(operation, mac).pipe(
        Effect.repeat({
          schedule: Schedule.spaced(provisionPoll).pipe(
            Schedule.upTo({ duration: provisionTimeout }),
          ),
          while: (device) => device !== undefined && provisioning(device),
        }),
        Effect.filterOrFail(
          (device): device is ClassicDevice => device?.state === deviceStates.connected,
          (device) =>
            RouterRequestFailed.make({
              operation,
              reason:
                device === undefined
                  ? "the device is gone from the router"
                  : provisioning(device)
                    ? `the device is still taking the change after ${provisionTimeout}`
                    : `the device is in state ${device.state}, not connected`,
            }),
        ),
      );

    // Every port write reads a device and writes its whole list back: one at a time, or one would undo another.
    const portWrites = yield* Semaphore.make(1);

    const ports: Ports = {
      read: (mac, index) =>
        Effect.gen(function* () {
          const device = yield* deviceOf(`reading device ${mac}`, mac);
          if (device === undefined || !hasPort(device, index)) return undefined;
          const ids = yield* networkIds;
          return portOf(ids, device, index);
        }),
      write: (mac, index, spec) =>
        Effect.gen(function* () {
          const operation = `changing port ${index} of device ${mac}`;
          const ids = yield* networkIds;
          const device = yield* deviceOf(operation, mac);
          if (device === undefined) {
            return yield* RouterRequestFailed.make({
              operation,
              reason: "the router manages no such device",
            });
          }
          if (!hasPort(device, index)) {
            return yield* RouterRequestFailed.make({
              operation,
              reason: `the device has no port ${index}`,
            });
          }
          const network = yield* Effect.fromNullishOr(ids.toClassic.get(spec.nativeNetworkId)).pipe(
            Effect.mapError(() =>
              RouterRequestFailed.make({
                operation,
                reason: `the classic API has no network for ${spec.nativeNetworkId}`,
              }),
            ),
          );
          const written = {
            port_idx: index,
            name: spec.name,
            native_networkconf_id: network,
            forward: spec.forward,
            tagged_vlan_mgmt: spec.taggedVlanMgmt,
            setting_preference: spec.settingPreference,
          };
          const current = device.port_overrides ?? [];
          const overrides =
            overrideOf(device, index) === undefined
              ? [...current, written]
              : Arr.map(current, (override) =>
                  indexOf(override) === index ? { ...override, ...written } : override,
                );
          yield* classicCall(operation, Schema.Unknown, "PUT", `rest/device/${device.id}`, {
            port_overrides: overrides,
          });
          const settled = yield* provisioned(operation, mac);
          const port = portOf(ids, settled, index);
          // Checked before the next write reads the list: one the router didn't keep would be lost again.
          if (!isPort(port.settings, spec)) {
            return yield* RouterRequestFailed.make({
              operation,
              reason: "the device took the change but its port does not have the settings written",
            });
          }
          return port;
        }).pipe((write) => portWrites.withPermit(write)),
    };

    return Router.of({ networks, zones, policies, clients, ports });
  }),
);
