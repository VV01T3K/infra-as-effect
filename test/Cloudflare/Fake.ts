import * as Arr from "effect/Array";
// A fake of Cloudflare's API (v4) for the endpoints the edge's resources call: zones (read), tunnels, their
// configuration and token, DNS records, a zone's phase rulesets and Access applications. It listens on 127.0.0.1
// over plain HTTP; `apiBaseUrl` points Alchemy's providers at it, so nothing reaches Cloudflare. It keeps what it is
// sent, as Cloudflare does, and answers in the API's envelope and casing (snake_case), with the error codes the
// client maps to tags (TunnelNotFound 1002, TunnelConfigurationNotFound 1055, RecordNotFound 81044, ...). A request
// it doesn't know is answered 404 and recorded in `unhandled`, so a test sees a call it didn't expect.
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

/** An object as the API stores and returns it. */
export type Json = Readonly<Record<string, unknown>>;

export interface FakeCloudflare {
  /** `http://127.0.0.1:<port>/client/v4`. */
  readonly apiBaseUrl: string;
  readonly accountId: string;
  /** The zone the account has, by name. */
  readonly zones: ReadonlyMap<string, { readonly id: string; readonly name: string }>;
  readonly tunnels: Map<string, Json>;
  /** Each tunnel's configuration (`config`), by tunnel id. */
  readonly configurations: Map<string, Json>;
  /** Every DNS record, by id. */
  readonly records: Map<string, Json>;
  /** Each zone's phase entrypoints, by `<zone id>/<phase>`. */
  readonly rulesets: Map<string, Json>;
  readonly applications: Map<string, Json>;
  /** Every request's method and path, in order. */
  readonly requests: ReadonlyArray<string>;
  readonly unhandled: ReadonlyArray<string>;
}

const Body = Schema.Record(Schema.String, Schema.Unknown);

const hex = (length: number) =>
  Str.slice(
    0,
    length,
  )(Str.replaceAll("-", "")(`${SecureRandom.uuidV4Unsafe()}${SecureRandom.uuidV4Unsafe()}`));

const envelope = (result: unknown, status = 200, info?: Json) =>
  Response.json(
    {
      success: true,
      errors: [],
      messages: [],
      result,
      ...(info === undefined ? {} : { result_info: info }),
    },
    { status },
  );

const failure = (status: number, code: number, message: string) =>
  Response.json(
    { success: false, errors: [{ code, message }], messages: [], result: null },
    { status },
  );

const listed = (items: ReadonlyArray<unknown>) =>
  envelope(items, 200, {
    page: 1,
    per_page: Math.max(items.length, 20),
    count: items.length,
    total_count: items.length,
    total_pages: 1,
  });

/** The objects of a list in a request's JSON. */
const objects = (value: unknown) => Arr.filter(Arr.isArray(value) ? value : [], Predicate.isObject);

const now = "2026-01-01T00:00:00.000000Z";

/** Serves a fake Cloudflare API with one account and the zones `zones`, for the enclosing scope. */
export const serve = Effect.fn("FakeCloudflare.serve")(function* (
  zoneNames: ReadonlyArray<string>,
) {
  const accountId = hex(32);
  const zones = new Map(Arr.map(zoneNames, (name) => [name, { id: hex(32), name }] as const));
  const tunnels = new Map<string, Json>();
  const configurations = new Map<string, Json>();
  const records = new Map<string, Json>();
  const rulesets = new Map<string, Json>();
  const applications = new Map<string, Json>();
  const requests: Array<string> = [];
  const unhandled: Array<string> = [];

  const zoneJson = (zone: { readonly id: string; readonly name: string }) => ({
    id: zone.id,
    name: zone.name,
    status: "active",
    paused: false,
    type: "full",
    development_mode: 0,
    name_servers: ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"],
    original_name_servers: [],
    original_registrar: null,
    original_dnshost: null,
    vanity_name_servers: [],
    created_on: now,
    modified_on: now,
    activated_on: now,
    account: { id: accountId, name: "fake" },
    owner: { id: null, type: "user", email: null },
    permissions: [],
    meta: { phishing_detected: false },
  });
  const zoneById = (id: string) =>
    Arr.findFirst([...zones.values()], (zone) => zone.id === id).pipe(Option.getOrUndefined);

  const handle = Effect.fnUntraced(function* (request: Request) {
    const url = new URL(request.url);
    const method = request.method;
    const path = Str.replace(/^\/client\/v4/, "")(url.pathname);
    requests.push(`${method} ${path}`);
    const body = Effect.promise((): Promise<unknown> => request.json()).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Body)),
    );
    const parts = Arr.filter(Str.split("/")(path), Str.isNonEmpty);
    const unknown = () => {
      unhandled.push(`${method} ${path}${url.search}`);
      return failure(404, 7003, `no route for ${method} ${path}`);
    };

    // Zones: read only.
    if (parts[0] === "zones" && parts.length === 1 && method === "GET") {
      const name = url.searchParams.get("name");
      return listed(
        Arr.map(
          Arr.filter([...zones.values()], (zone) => name === null || zone.name === name),
          zoneJson,
        ),
      );
    }
    const zone = parts[0] === "zones" && parts[1] !== undefined ? zoneById(parts[1]) : undefined;
    if (parts[0] === "zones" && parts.length === 2 && method === "GET") {
      return zone === undefined
        ? failure(404, 1001, "Invalid zone identifier")
        : envelope(zoneJson(zone));
    }

    // DNS records.
    if (zone !== undefined && parts[2] === "dns_records") {
      const id = parts[3];
      if (id === undefined && method === "GET") {
        const name = url.searchParams.get("name.exact") ?? url.searchParams.get("name");
        const type = url.searchParams.get("type");
        return listed(
          Arr.filter(
            [...records.values()],
            (record) =>
              record["zone_id"] === zone.id &&
              (name === null || record["name"] === name) &&
              (type === null || record["type"] === type),
          ),
        );
      }
      if (id === undefined && method === "POST") {
        const sent = yield* body;
        const clash = Arr.some(
          [...records.values()],
          (record) =>
            record["zone_id"] === zone.id &&
            record["name"] === sent["name"] &&
            (record["type"] === "CNAME" ||
              sent["type"] === "CNAME" ||
              (record["type"] === sent["type"] && record["content"] === sent["content"])),
        );
        if (clash) return failure(400, 81057, "An identical record already exists.");
        const record = {
          ttl: 1,
          proxied: false,
          ...sent,
          id: hex(32),
          zone_id: zone.id,
          zone_name: zone.name,
          proxiable: true,
          created_on: now,
          modified_on: now,
          meta: {},
          settings: {},
          tags: [],
          comment: null,
        };
        records.set(record.id, record);
        return envelope(record);
      }
      const current = id === undefined ? undefined : records.get(id);
      if (id === undefined || current === undefined || current["zone_id"] !== zone.id) {
        return failure(404, 81044, "Record does not exist.");
      }
      if (method === "GET") return envelope(current);
      if (method === "DELETE") {
        records.delete(id);
        return envelope({ id });
      }
      if (method === "PUT" || method === "PATCH") {
        const sent = yield* body;
        const record = {
          ...(method === "PATCH" ? current : {}),
          ...sent,
          id,
          zone_id: zone.id,
          zone_name: zone.name,
          created_on: current["created_on"],
          modified_on: now,
        };
        records.set(id, record);
        return envelope(record);
      }
      return unknown();
    }

    // Phase entrypoint rulesets.
    if (zone !== undefined && parts[2] === "rulesets") {
      if (parts.length === 3 && method === "GET") {
        return listed(
          Arr.filter([...rulesets.values()], (ruleset) => ruleset["zone_id"] === zone.id),
        );
      }
      if (parts[3] === "phases" && parts[4] !== undefined && parts[5] === "entrypoint") {
        const key = `${zone.id}/${parts[4]}`;
        const current = rulesets.get(key);
        if (method === "GET") {
          return current === undefined
            ? failure(404, 10003, "could not find entrypoint ruleset in the zone")
            : envelope(current);
        }
        if (method === "PUT") {
          const sent = yield* body;
          const version = String(Number(current?.["version"] ?? "0") + 1);
          const rules = Arr.map(objects(sent["rules"]), (rule) => ({
            id: hex(32),
            version,
            last_updated: now,
            ...rule,
          }));
          const ruleset = {
            id: Predicate.isString(current?.["id"]) ? current["id"] : hex(32),
            kind: "zone",
            phase: parts[4],
            name: sent["name"] ?? "default",
            description: sent["description"] ?? "",
            rules,
            version,
            last_updated: now,
            zone_id: zone.id,
          };
          rulesets.set(key, ruleset);
          return envelope(ruleset);
        }
      }
      if (
        parts[3] !== undefined &&
        parts[4] === "rules" &&
        parts[5] !== undefined &&
        method === "DELETE"
      ) {
        const entry = Arr.findFirst(
          [...rulesets.entries()],
          ([, ruleset]) => ruleset["id"] === parts[3],
        );
        if (Option.isNone(entry)) return failure(404, 10003, "ruleset not found");
        const [key, ruleset] = entry.value;
        const rules = Arr.filter(objects(ruleset["rules"]), (rule) => rule["id"] !== parts[5]);
        const updated = { ...ruleset, rules };
        rulesets.set(key, updated);
        return envelope(updated);
      }
      return unknown();
    }

    if (parts[0] !== "accounts" || parts[1] !== accountId) return unknown();

    // Tunnels: listed at /tunnels (every kind) and /cfd_tunnel, the rest at /cfd_tunnel.
    if (parts[2] === "tunnels" || parts[2] === "cfd_tunnel") {
      const id = parts[3];
      if (id === undefined && method === "GET") {
        const name = url.searchParams.get("name");
        const deleted = url.searchParams.get("is_deleted");
        return listed(
          Arr.filter(
            [...tunnels.values()],
            (tunnel) =>
              (name === null || tunnel["name"] === name) &&
              (deleted !== "false" || tunnel["deleted_at"] === null),
          ),
        );
      }
      if (parts[2] === "tunnels") return unknown();
      if (id === undefined && method === "POST") {
        const sent = yield* body;
        const taken = Arr.some(
          [...tunnels.values()],
          (tunnel) => tunnel["name"] === sent["name"] && tunnel["deleted_at"] === null,
        );
        if (taken) return failure(409, 1013, "You already have a tunnel with this name.");
        const tunnelId = SecureRandom.uuidV4Unsafe();
        const tunnel = {
          id: tunnelId,
          name: sent["name"],
          account_tag: accountId,
          config_src: sent["config_src"] ?? "cloudflare",
          created_at: now,
          deleted_at: null,
          connections: [],
          conns_active_at: null,
          conns_inactive_at: now,
          remote_config: (sent["config_src"] ?? "cloudflare") === "cloudflare",
          status: "inactive",
          tun_type: "cfd_tunnel",
          metadata: {},
        };
        tunnels.set(tunnelId, tunnel);
        return envelope(tunnel);
      }
      const current = id === undefined ? undefined : tunnels.get(id);
      if (id === undefined || current === undefined) return failure(404, 1002, "Tunnel not found");
      if (parts.length === 4 && method === "GET") return envelope(current);
      if (parts.length === 4 && method === "DELETE") {
        const deleted = { ...current, deleted_at: now };
        tunnels.set(id, deleted);
        return envelope(deleted);
      }
      if (parts[4] === "token" && method === "GET") {
        return current["deleted_at"] === null
          ? envelope(`fake-token-${id}`)
          : failure(404, 1054, "Tunnel token not found");
      }
      if (parts[4] === "configurations") {
        if (method === "GET") {
          const config = configurations.get(id);
          return config === undefined
            ? failure(404, 1055, "Tunnel configuration not found")
            : envelope(config);
        }
        if (method === "PUT") {
          const sent = yield* body;
          const version = Number(configurations.get(id)?.["version"] ?? 0) + 1;
          const config = {
            tunnel_id: id,
            account_id: accountId,
            version,
            config: sent["config"] ?? {},
            source: "cloudflare",
            created_at: now,
          };
          configurations.set(id, config);
          return envelope(config);
        }
      }
      return unknown();
    }

    // Access applications.
    if (parts[2] === "access" && parts[3] === "apps") {
      const id = parts[4];
      if (id === undefined && method === "GET") return listed([...applications.values()]);
      if (id === undefined && method === "POST") {
        const sent = yield* body;
        const appId = SecureRandom.uuidV4Unsafe();
        const application = {
          session_duration: "24h",
          ...sent,
          id: appId,
          uid: appId,
          aud: hex(64),
          policies: Arr.map(objects(sent["policies"]), (policy, index) => ({
            id: SecureRandom.uuidV4Unsafe(),
            precedence: index + 1,
            ...policy,
          })),
          created_at: now,
          updated_at: now,
        };
        applications.set(appId, application);
        return envelope(application);
      }
      const current = id === undefined ? undefined : applications.get(id);
      if (id === undefined || current === undefined) {
        return failure(404, 12130, "access.api.error.not_found");
      }
      if (method === "GET") return envelope(current);
      if (method === "DELETE") {
        applications.delete(id);
        return envelope({ id });
      }
      if (method === "PUT") {
        const sent = yield* body;
        const application = {
          ...sent,
          id,
          uid: id,
          aud: current["aud"],
          policies: Arr.map(objects(sent["policies"]), (policy, index) => ({
            id: SecureRandom.uuidV4Unsafe(),
            precedence: index + 1,
            ...policy,
          })),
          created_at: current["created_at"],
          updated_at: now,
        };
        applications.set(id, application);
        return envelope(application);
      }
    }
    return unknown();
  });

  const context = yield* Effect.context();
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (request) =>
          Effect.runPromiseWith(context)(
            handle(request).pipe(
              Effect.catch((error) => Effect.succeed(failure(400, 1000, String(error)))),
            ),
          ),
      }),
    ),
    (running) => Effect.promise(() => running.stop(true)),
  );

  const fake: FakeCloudflare = {
    apiBaseUrl: `http://127.0.0.1:${server.port}/client/v4`,
    accountId,
    zones,
    tunnels,
    configurations,
    records,
    rulesets,
    applications,
    requests,
    unhandled,
  };
  return fake;
});
