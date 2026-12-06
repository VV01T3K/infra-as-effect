/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// The Tailscale router against Headscale, a local control plane, on the stage's internal network: nothing reaches
// Tailscale's own. Headscale takes the policy `policy()` renders, so its autoApprovers approve the routes. tailscaled
// talks to a control plane over TLS only: Headscale gets a certificate from a CA made here, which the guests trust.
import { expect } from "bun:test";
import * as Docker from "@alchemy.run/docker";
import * as Test from "@alchemy.run/test/Bun";
import * as Plan from "alchemy/Plan";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Path from "effect/Path";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Process from "../../src/lib/Process.ts";
import { CertificateAuthority } from "../../src/lib/Ssh/CertificateAuthority.ts";
import { makeIdentity, type Options, SshClient } from "../../src/lib/Ssh/SshClient.ts";
import * as Host from "../../src/providers/Host/index.ts";
import * as TailscaleProvider from "../../src/providers/Tailscale/index.ts";
import { policy, Tailscale } from "../../src/Tailscale/index.ts";
import * as Debian from "../fixtures/DebianGuests.ts";
import type * as Dev from "../fixtures/DevGuests.ts";
import { docker, eventually } from "../fixtures/Docker.ts";
import * as FixtureStack from "../fixtures/Stack.ts";

const headscaleImage =
  "headscale/headscale:v0.29.8@sha256:f549a444481d7ab0ad8b506a7ee43cadb00001a20fbaec34b56f8ccb136735e0";

const tag = "tag:interloper";
/** A second tag, for a node that changes its tags. */
const spare = "tag:spare";
const routes = ["10.1.0.30/32", "10.20.0.11/32"];
const exitRoutes = ["0.0.0.0/0", "::/0"];

const login = Deferred.makeUnsafe<Options>();
const ssh = Layer.effect(
  SshClient,
  Deferred.await(login).pipe(Effect.flatMap(SshClient.make)),
).pipe(Layer.orDie);
const { test, beforeAll } = Test.make({
  providers: Layer.mergeAll(
    Host.providers().pipe(Layer.provide(ssh)),
    TailscaleProvider.providers().pipe(Layer.provide(ssh)),
  ),
});

const headscaleConfig = `server_url: https://headscale
listen_addr: 0.0.0.0:443
metrics_listen_addr: 127.0.0.1:9090
grpc_listen_addr: 127.0.0.1:50443
tls_cert_path: /etc/headscale/tls.crt
tls_key_path: /etc/headscale/tls.key
noise:
  private_key_path: /var/lib/headscale/noise_private.key
prefixes:
  v4: 100.64.0.0/10
  v6: fd7a:115c:a1e0::/48
  allocation: sequential
# Headscale needs a relay to name; this one answers nothing, and the stage's nodes need none.
derp:
  server:
    enabled: false
  urls: []
  paths: [/etc/headscale/derp.yaml]
  auto_update_enabled: false
database:
  type: sqlite
  sqlite:
    path: /var/lib/headscale/db.sqlite
dns:
  magic_dns: false
  base_domain: tailnet.invalid
  override_local_dns: false
policy:
  mode: file
  path: /etc/headscale/policy.json
unix_socket: /var/run/headscale/headscale.sock
unix_socket_permission: "0770"
`;

const derpMap = `regions:
  900:
    regionid: 900
    regioncode: none
    regionname: Answers nothing
    nodes:
      - name: 900a
        regionid: 900
        hostname: derp.invalid
`;

const fixture = beforeAll(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const ca = yield* CertificateAuthority.makeLocal;
    const stage = yield* Debian.make({ name: "tailscale", guests: 1 }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );

    // Headscale as a fixture stack of its own on the stage's network, removed before the network. Its files, in the
    // stack's directory: its configuration, the policy, and a certificate for "headscale" from a CA of this run.
    const name = `${stage.network}-headscale`;
    const headscaleStack = yield* FixtureStack.make("tailscale-headscale", Docker.providers());
    const dir = headscaleStack.directory;
    yield* Process.run("sh", [
      "-ec",
      `cd ${dir}
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout ca.key -out ca.crt -days 1 -subj /CN=stage-ca 2>/dev/null
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout tls.key -out tls.csr -subj /CN=headscale 2>/dev/null
printf 'subjectAltName=DNS:headscale\\n' > ext
openssl x509 -req -in tls.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 1 -extfile ext -out tls.crt 2>/dev/null
chmod 644 tls.key
mkdir headscale && mv tls.crt tls.key headscale/`,
    ]);
    yield* fs.writeFileString(path.join(dir, "headscale/config.yaml"), headscaleConfig);
    yield* fs.writeFileString(path.join(dir, "headscale/derp.yaml"), derpMap);
    const rendered = policy({ tag, owners: ["owner@"], routes, exitNode: true });
    const policyJson = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
      ...rendered,
      tagOwners: { ...rendered.tagOwners, [spare]: ["owner@"] },
    });
    yield* fs.writeFileString(path.join(dir, "headscale/policy.json"), policyJson);
    yield* headscaleStack.deploy(
      Docker.Container("headscale", {
        name,
        image: headscaleImage,
        command: ["serve"],
        networks: [{ name: stage.network, aliases: ["headscale"] }],
        dnsSearch: ["."],
        volumes: [
          {
            hostPath: path.join(dir, "headscale"),
            containerPath: "/etc/headscale",
            readOnly: true,
          },
        ],
        tmpfs: [{ path: "/var/lib/headscale" }, { path: "/var/run/headscale" }],
        stopTimeout: 0,
        start: true,
      }),
    );
    // Until Headscale has started.
    yield* docker(["exec", name, "headscale", "users", "create", "owner"]).pipe(
      eventually({ every: "250 millis", within: "30 seconds" }),
    );
    const preauthKey = (keyTag: string) =>
      docker([
        "exec",
        name,
        "headscale",
        "preauthkeys",
        "create",
        "--user",
        "1",
        "--reusable",
        "--tags",
        keyTag,
        "--expiration",
        "1h",
      ]).pipe(
        Effect.map((output) => Option.getOrElse(Arr.last(Str.split(output, "\n")), () => "")),
      );
    const authKey = yield* preauthKey(tag);
    const spareKey = yield* preauthKey(spare);

    yield* Effect.forEach(
      stage.guests,
      (guest) =>
        Effect.gen(function* () {
          yield* docker([
            "cp",
            path.join(dir, "ca.crt"),
            `${guest.name}:/usr/local/share/ca-certificates/stage-ca.crt`,
          ]);
          yield* docker(["exec", guest.name, "update-ca-certificates"]);
        }),
      { concurrency: "unbounded" },
    );

    const identity = yield* makeIdentity({ principals: ["root"], validity: "1 hour" }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );
    yield* Deferred.succeed(login, { identity, knownHosts: stage.knownHosts, user: "root" });
    const first = yield* Effect.fromOption(Arr.get(stage.guests, 0));
    return {
      first,
      headscale: name,
      authKey: Redacted.make(authKey),
      spareKey: Redacted.make(spareKey),
    };
  }),
  { timeout: 300_000 },
);

const HeadscaleNodes = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.Union([Schema.Finite, Schema.String]),
    given_name: Schema.String,
    online: Schema.optional(Schema.Boolean),
    tags: Schema.String.pipe(Schema.Array, Schema.optional),
    approved_routes: Schema.String.pipe(Schema.Array, Schema.optional),
  }).pipe(Schema.Array),
);

/** The node Headscale knows by `nodeId`: its name, tags and approved routes, sorted. */
const inHeadscale = (headscale: string, nodeId: string) =>
  docker(["exec", headscale, "headscale", "nodes", "list", "--output", "json"]).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(HeadscaleNodes)),
    Effect.map((nodes) => {
      const node = Option.getOrUndefined(Arr.findFirst(nodes, (entry) => `${entry.id}` === nodeId));
      return node === undefined
        ? undefined
        : {
            name: node.given_name,
            online: node.online ?? false,
            tags: node.tags ?? [],
            approved: Arr.sort(node.approved_routes ?? [], Order.String),
          };
    }),
  );

const stdoutInGuest = (guest: Dev.Guest, script: string) =>
  docker(["exec", guest.name, "sh", "-c", script]);

const actions = (plan: Plan.Plan) =>
  Record.fromEntries(
    Arr.map(Plan.describePlan(plan).resources, (row) => [row.logicalId, row.action] as const),
  );

const router = (host: string, authKey: Redacted.Redacted, tags: ReadonlyArray<string> = [tag]) =>
  Effect.gen(function* () {
    const { node } = yield* Tailscale("interloper", {
      guest: { host },
      hostname: "interloper",
      authKey,
      tags,
      routes,
      exitNode: true,
      loginServer: "https://headscale",
    });
    return { nodeId: node.nodeId };
  });

test.provider(
  "the router logs in tagged, its routes approved by policy, is put back when changed by hand, logs in as a new node when its guest is rebuilt, and again for other tags",
  (stack) =>
    Effect.gen(function* () {
      const { first, headscale, authKey, spareKey } = yield* fixture;
      yield* stack.destroy();
      const approved = Arr.sort([...routes, ...exitRoutes], Order.String);

      const deployed = yield* stack.deploy(router(first.address, authKey));
      const node = yield* inHeadscale(headscale, deployed.nodeId);
      expect(node).toEqual({ name: "interloper", online: true, tags: [tag], approved });
      const forwarding = yield* stdoutInGuest(
        first,
        "sysctl -n net.ipv4.ip_forward net.ipv6.conf.all.forwarding",
      );
      expect(forwarding).toBe("1\n1");
      const keyFile = yield* stdoutInGuest(
        first,
        "stat -c '%a %U' /etc/infra-as-effect/tailscale-auth-key",
      );
      expect(keyFile).toBe("600 root");

      const again = yield* stack.plan(router(first.address, authKey));
      expect(Arr.dedupe(Record.values(actions(again)))).toEqual(["noop"]);

      // Changed by hand: source NAT off, a route gone. The plan sees it; the deploy puts it back, same node.
      yield* stdoutInGuest(
        first,
        "tailscale set --snat-subnet-routes=false --advertise-routes=10.1.0.30/32",
      );
      const drifted = yield* stack.plan(router(first.address, authKey));
      expect(actions(drifted)["node"]).toBe("update");
      const restored = yield* stack.deploy(router(first.address, authKey));
      expect(restored.nodeId).toBe(deployed.nodeId);
      const prefs = yield* stdoutInGuest(first, "tailscale debug prefs").pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.fromJsonString(
              Schema.Struct({ NoSNAT: Schema.Boolean, CorpDNS: Schema.Boolean }),
            ),
          ),
        ),
      );
      expect(prefs).toEqual({ NoSNAT: false, CorpDNS: false });

      // Rebuilt: the guest comes back at its address with nothing of Tailscale's. The same key makes a new node,
      // its routes approved with no one asked.
      yield* stdoutInGuest(
        first,
        "systemctl stop tailscaled && DEBIAN_FRONTEND=noninteractive apt-get -qq -y purge tailscale >/dev/null && rm -rf /var/lib/tailscale /etc/infra-as-effect /etc/sysctl.d/99-tailscale.conf /etc/apt/sources.list.d/tailscale.sources && sysctl -q -w net.ipv4.ip_forward=0",
      );
      const rebuilt = yield* stack.deploy(router(first.address, authKey));
      expect(rebuilt.nodeId).not.toBe(deployed.nodeId);
      const newNode = yield* inHeadscale(headscale, rebuilt.nodeId);
      // The old node keeps its name, offline, until it is removed from the tailnet.
      expect(newNode).toEqual({ name: "interloper-1", online: true, tags: [tag], approved });

      // Other tags, with a key that gives them: the node logs in again and carries them.
      const retagged = yield* stack.deploy(router(first.address, spareKey, [spare]));
      const retaggedNode = yield* inHeadscale(headscale, retagged.nodeId);
      expect(retaggedNode?.tags).toEqual([spare]);

      yield* stack.destroy();
      const left = yield* stdoutInGuest(
        first,
        "command -v tailscale || echo none; [ -e /etc/infra-as-effect/tailscale-auth-key ] && echo key || echo no-key",
      );
      expect(left).toBe("none\nno-key");
    }),
  { timeout: 600_000 },
);
