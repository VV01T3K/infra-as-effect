/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// The Tailscale router against Headscale, a local control plane, on the stage's internal network: nothing reaches
// Tailscale's own. Headscale takes the policy `policy()` renders, so its autoApprovers approve the routes. tailscaled
// talks to a control plane over TLS only: Headscale gets a certificate from a CA made here, which the guests trust.
import { expect } from "bun:test";
import * as Docker from "@alchemy.run/docker";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Path from "effect/Path";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Host from "../../src/providers/Host/index.ts";
import * as TailscaleProvider from "../../src/providers/Tailscale/index.ts";
import { policy, Tailscale } from "../../src/Tailscale/index.ts";
import * as Debian from "../fixtures/DebianGuests.ts";
import * as Dev from "../fixtures/DevGuests.ts";
import { docker, eventually } from "../fixtures/Docker.ts";
import * as Test from "../fixtures/Harness.ts";
import {
  config as headscaleConfig,
  derpMap,
  image as headscaleImage,
} from "../fixtures/Headscale.ts";
import { actions } from "../fixtures/Plan.ts";
import * as FixtureStack from "../fixtures/Stack.ts";
import * as TailscaleApi from "../fixtures/TailscaleApi.ts";
import * as Tls from "../fixtures/Tls.ts";

const tag = "tag:interloper";
/** A second tag, for a node that changes its tags. */
const spare = "tag:spare";
const routes = ["10.1.0.30/32", "10.20.0.11/32"];
const exitRoutes = ["0.0.0.0/0", "::/0"];

const harness = Dev.sshHarness();
const api = Deferred.makeUnsafe<TailscaleProvider.Connection>();
const { test, beforeAll } = Test.make({
  providers: Layer.mergeAll(
    Host.providers().pipe(Layer.provide(harness.ssh)),
    TailscaleProvider.providers().pipe(
      Layer.provide(harness.ssh),
      Layer.provide(api.pipe(Deferred.await, Layer.succeed(TailscaleProvider.Credentials))),
    ),
  ),
});

const fixture = beforeAll(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stage } = yield* harness.start(Debian.make({ name: "tailscale", guests: 1 }));

    // Headscale as a fixture stack of its own on the stage's network, removed before the network. Its files, in the
    // stack's directory: its configuration, the policy, and a certificate for "headscale" from a CA of this run.
    const name = `${stage.network}-headscale`;
    const headscaleStack = yield* FixtureStack.make("tailscale-headscale", Docker.providers());
    const dir = headscaleStack.directory;
    yield* Tls.makeCa(dir);
    const cert = yield* Tls.certificate({ directory: dir, name: "headscale" });
    yield* fs.makeDirectory(path.join(dir, "headscale"));
    yield* fs.writeFileString(path.join(dir, "headscale/tls.crt"), cert.certificate);
    yield* fs.writeFileString(path.join(dir, "headscale/tls.key"), Redacted.value(cert.key));
    yield* fs.writeFileString(
      path.join(dir, "headscale/config.yaml"),
      headscaleConfig({ serverUrl: "https://headscale" }),
    );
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
      eventually({ every: "250 millis", container: name }),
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
        "--tags",
        keyTag,
        "--expiration",
        "1h",
      ]).pipe(
        Effect.map((output) => Option.getOrElse(Arr.last(Str.split(output, "\n")), () => "")),
      );
    // Headscale has no OAuth clients: the stand-in for Tailscale's API gives its keys, each for one login.
    const connection = yield* TailscaleApi.serve(preauthKey);
    yield* Deferred.succeed(api, connection);

    yield* Effect.forEach(
      stage.guests,
      (guest) =>
        Effect.gen(function* () {
          yield* docker([
            "cp",
            path.join(dir, "ca.pem"),
            `${guest.name}:/usr/local/share/ca-certificates/stage-ca.crt`,
          ]);
          yield* docker(["exec", guest.name, "update-ca-certificates"]);
        }),
      { concurrency: "unbounded" },
    );

    const first = yield* Effect.fromOption(Arr.get(stage.guests, 0));
    return {
      first,
      headscale: name,
    };
  }),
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

class NotSettled extends Schema.TaggedError<NotSettled, { readonly brand: unique symbol }>()(
  "NotSettled",
  { message: Schema.String },
) {}

/** Waits until Headscale has the node as `expected`: `tailscale up` returns before Headscale marks it online. */
const settled = (
  headscale: string,
  nodeId: string,
  expected: Effect.Success<ReturnType<typeof inHeadscale>>,
) =>
  inHeadscale(headscale, nodeId).pipe(
    Effect.filterOrFail(
      (node) => Equal.equals(node, expected),
      (node) => NotSettled.make({ message: `Headscale has ${Bun.inspect(node)}` }),
    ),
    eventually({ container: headscale }),
  );

const router = (host: string, tags: ReadonlyArray<string> = [tag]) =>
  Effect.gen(function* () {
    const { node } = yield* Tailscale("interloper", {
      guest: { host },
      hostname: "interloper",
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
      const { first, headscale } = yield* fixture;
      yield* stack.destroy();
      const approved = Arr.sort([...routes, ...exitRoutes], Order.String);

      const deployed = yield* stack.deploy(router(first.address));
      yield* settled(headscale, deployed.nodeId, {
        name: "interloper",
        online: true,
        tags: [tag],
        approved,
      });
      const forwarding = yield* Dev.inGuest(
        first,
        "sysctl -n net.ipv4.ip_forward net.ipv6.conf.all.forwarding",
      );
      expect(forwarding).toBe("1\n1");
      // The key is gone with the login.
      const kept = yield* Dev.inGuest(
        first,
        "ls -d /run/infra-as-effect.* 2>/dev/null || echo none",
      );
      expect(kept).toBe("none");

      const again = yield* stack.plan(router(first.address));
      expect(Arr.dedupe(Record.values(actions(again)))).toEqual(["noop"]);

      // Changed by hand: source NAT off, a route gone. The plan sees it; the deploy puts it back, same node.
      yield* Dev.inGuest(
        first,
        "tailscale set --snat-subnet-routes=false --advertise-routes=10.1.0.30/32",
      );
      const drifted = yield* stack.plan(router(first.address));
      expect(actions(drifted)["interloper/node"]).toBe("update");
      const restored = yield* stack.deploy(router(first.address));
      expect(restored.nodeId).toBe(deployed.nodeId);
      const prefs = yield* Dev.inGuest(first, "tailscale debug prefs").pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.fromJsonString(
              Schema.Struct({ NoSNAT: Schema.Boolean, CorpDNS: Schema.Boolean }),
            ),
          ),
        ),
      );
      expect(prefs).toEqual({ NoSNAT: false, CorpDNS: false });

      // Rebuilt: the guest comes back at its address with nothing of Tailscale's. It logs in as a new node,
      // its routes approved with no one asked.
      yield* Dev.inGuest(
        first,
        "systemctl stop tailscaled && DEBIAN_FRONTEND=noninteractive apt-get -qq -y purge tailscale >/dev/null && rm -rf /var/lib/tailscale /etc/sysctl.d/99-tailscale.conf /etc/apt/sources.list.d/tailscale.sources && sysctl -q -w net.ipv4.ip_forward=0",
      );
      const rebuilt = yield* stack.deploy(router(first.address));
      expect(rebuilt.nodeId).not.toBe(deployed.nodeId);
      // The old node keeps its name, offline, until it is removed from the tailnet.
      yield* settled(headscale, rebuilt.nodeId, {
        name: "interloper-1",
        online: true,
        tags: [tag],
        approved,
      });

      // Other tags: the node logs in again and carries them.
      const retagged = yield* stack.deploy(router(first.address, [spare]));
      const retaggedNode = yield* inHeadscale(headscale, retagged.nodeId);
      expect(retaggedNode?.tags).toEqual([spare]);

      yield* stack.destroy();
      const left = yield* Dev.inGuest(first, "command -v tailscale || echo none");
      expect(left).toBe("none");
    }),
);
