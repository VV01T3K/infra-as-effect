// Unit tests for Technitium primary discovery hints, split-brain detection, and per-providers() layer isolation.
import { expect } from "bun:test";
import * as Test from "@alchemy.run/test/Bun";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Str from "effect/String";
import * as Technitium from "../../../src/providers/Technitium/index.ts";
import {
  onPrimary,
  PrimaryHintLayer,
  recordPrimary,
} from "../../../src/providers/Technitium/Primary.ts";

const { test } = Test.make({ providers: Layer.empty, sidecar: false });

const domain = "unit.test.invalid";
const nodeA = "https://192.0.2.1:53443";
const nodeB = "https://192.0.2.2:53443";
const nodeC = "https://192.0.2.3:53443";

type NodeRole = "Primary" | "Secondary" | "unreachable";

const fakeHttp = (
  roles: Readonly<globalThis.Record<string, NodeRole>>,
  hits: Array<string>,
): HttpClient.HttpClient =>
  HttpClient.make((request) => {
    const url = new URL(request.url);
    const origin = url.origin;
    hits.push(`${origin}${url.pathname}`);
    const role = roles[origin] ?? "unreachable";
    if (role === "unreachable") {
      return Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request,
            cause: new Error("unreachable"),
          }),
        }),
      );
    }
    const body = Str.endsWith("/user/login")(url.pathname)
      ? { status: "ok", token: "tok" }
      : Str.endsWith("/user/logout")(url.pathname)
        ? { status: "ok" }
        : Str.endsWith("/admin/cluster/state")(url.pathname)
          ? {
              status: "ok",
              response: {
                clusterInitialized: true,
                clusterDomain: domain,
                clusterNodes: [{ name: `n.${domain}`, type: role, state: "Self" }],
              },
            }
          : Str.endsWith("/zones/list")(url.pathname)
            ? { status: "ok", response: { zones: [] } }
            : { status: "ok", response: {} };
    return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body)));
  });

const credentials = Layer.succeed(
  Technitium.Credentials,
  Effect.succeed({ username: "admin", password: Redacted.make("secret") }),
);

test(
  "production timeout defaults are unchanged",
  Effect.gen(function* () {
    const client = yield* Technitium.ClientOptions;
    const cluster = yield* Technitium.ClusterOptions;
    expect(Duration.toMillis(client.callTimeout)).toBe(30_000);
    expect(Duration.toMillis(cluster.readyTimeout)).toBe(120_000);
    expect(cluster.readyPoll).toBeUndefined();
  }),
);

test(
  "a hinted primary skips the dead stale primaryUrl on a 2-node cluster",
  Effect.gen(function* () {
    const hits: Array<string> = [];
    const reached = yield* Effect.gen(function* () {
      yield* recordPrimary({ domain, url: nodeB });
      return yield* onPrimary({ domain, primaryUrl: nodeA, urls: [nodeA, nodeB] }, (api) =>
        Effect.succeed(api.url),
      );
    }).pipe(
      Effect.provide([
        credentials,
        Layer.succeed(
          HttpClient.HttpClient,
          fakeHttp({ [nodeA]: "unreachable", [nodeB]: "Primary" }, hits),
        ),
        Layer.fresh(PrimaryHintLayer),
      ]),
    );
    expect(reached).toBe(nodeB);
    expect(Arr.some(hits, Str.startsWith(nodeA))).toBe(false);
  }),
);

test(
  "a hinted primary still catches split-brain among non-recorded nodes",
  Effect.gen(function* () {
    const hits: Array<string> = [];
    const error = yield* Effect.gen(function* () {
      yield* recordPrimary({ domain, url: nodeB });
      return yield* Effect.flip(
        onPrimary({ domain, primaryUrl: nodeA, urls: [nodeA, nodeB, nodeC] }, (api) =>
          Effect.succeed(api.url),
        ),
      );
    }).pipe(
      Effect.provide([
        credentials,
        Layer.succeed(
          HttpClient.HttpClient,
          fakeHttp({ [nodeA]: "unreachable", [nodeB]: "Primary", [nodeC]: "Primary" }, hits),
        ),
        Layer.fresh(PrimaryHintLayer),
      ]),
    );
    expect(error).toBeInstanceOf(Technitium.SplitBrain);
    expect(Arr.some(hits, Str.startsWith(nodeA))).toBe(false);
  }),
);

test(
  "a stale hint does not bypass split-brain when recorded primary and a third node both claim primary",
  Effect.gen(function* () {
    const hits: Array<string> = [];
    const error = yield* Effect.gen(function* () {
      yield* recordPrimary({ domain, url: nodeB });
      return yield* Effect.flip(
        onPrimary({ domain, primaryUrl: nodeA, urls: [nodeA, nodeB, nodeC] }, (api) =>
          Effect.succeed(api.url),
        ),
      );
    }).pipe(
      Effect.provide([
        credentials,
        Layer.succeed(
          HttpClient.HttpClient,
          fakeHttp({ [nodeA]: "Primary", [nodeB]: "Secondary", [nodeC]: "Primary" }, hits),
        ),
        Layer.fresh(PrimaryHintLayer),
      ]),
    );
    expect(error).toBeInstanceOf(Technitium.SplitBrain);
    expect(Arr.some(hits, Str.startsWith(nodeA))).toBe(true);
  }),
);

test(
  "two providers() instances built in the same MemoMap do not share hints",
  Effect.scoped(
    Effect.gen(function* () {
      const hitsA: Array<string> = [];
      const hitsB: Array<string> = [];
      const memoMap = yield* Layer.makeMemoMap;
      const scope = yield* Effect.scope;
      const layerA = Technitium.providers().pipe(
        Layer.provide([
          credentials,
          Layer.succeed(
            HttpClient.HttpClient,
            fakeHttp({ [nodeA]: "unreachable", [nodeB]: "Primary" }, hitsA),
          ),
        ]),
      );
      const layerB = Technitium.providers().pipe(
        Layer.provide([
          credentials,
          Layer.succeed(
            HttpClient.HttpClient,
            fakeHttp({ [nodeA]: "unreachable", [nodeB]: "Primary" }, hitsB),
          ),
        ]),
      );
      const ctxA = yield* Layer.buildWithMemoMap(layerA, memoMap, scope);
      const ctxB = yield* Layer.buildWithMemoMap(layerB, memoMap, scope);
      const providersA = Context.get(ctxA, Technitium.Providers);
      const providersB = Context.get(ctxB, Technitium.Providers);
      const zoneA = yield* Effect.fromNullishOr(providersA.get("Technitium.Zone"));
      const zoneB = yield* Effect.fromNullishOr(providersB.get("Technitium.Zone"));
      const cluster = {
        domain,
        primary: "a",
        primaryUrl: nodeA,
        nodes: ["a", "b"],
        urls: [nodeA, nodeB],
      };
      const readProps = {
        id: "z",
        fqn: "z",
        instanceId: "z",
        olds: { cluster, name: "app.test.invalid", type: "Primary" },
        output: undefined,
      };
      // Instance A discovers nodeB is primary and records its hint.
      yield* zoneA.read?.(readProps) ?? Effect.die("ZoneProvider has no read");
      // Instance B must NOT inherit instance A's hint: it must probe nodeA first.
      yield* zoneB.read?.(readProps) ?? Effect.die("ZoneProvider has no read");
      expect(Arr.some(hitsB, Str.startsWith(nodeA))).toBe(true);
    }),
  ),
);
