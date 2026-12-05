// Proxmox.Lxc live, against the check stage's Proxmox VE: its API, its Alpine template (baked into the stage's cache
// when the cache is built), its local-lvm storage and vmbr0. The guests have no route anywhere: QEMU's user network
// gives them none at their addresses. The scenarios are split over two test files (`parts`), each with a stage of its
// own, so that they run at the same time.
import * as Test from "@alchemy.run/test/Bun";
import * as Proxmox from "@distilled.cloud/proxmox";
import * as Access from "@distilled.cloud/proxmox/access";
import * as Lxc from "@distilled.cloud/proxmox/nodes_lxc";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import { tags } from "../../src/Proxmox/Config.ts";
import * as ProxmoxLxc from "../../src/Proxmox/index.ts";
import { LiveNode } from "../../src/Proxmox/Live.ts";
import { ProxmoxNode } from "../../src/Proxmox/Node.ts";
import * as Check from "../../src/Stages/Check.ts";
import { type Environment, scenarios } from "./scenarios.ts";

interface Token {
  readonly tokenId: Redacted.Redacted;
  readonly tokenSecret: Redacted.Redacted;
}

interface Stage {
  readonly pve: Check.CheckStage;
  readonly http: HttpClient.HttpClient;
  readonly root: Token;
  /** Administrator on `/`; `denyGuest` takes one guest's path away from it. */
  readonly limited: Token;
  /** No permissions at all. */
  readonly none: Token;
  /** The token the stack's provider calls with. */
  readonly current: Ref.Ref<Token>;
}

/** The scenarios each check-stage test file runs: the slow mount scenarios, and the rest. */
const parts = {
  guests: [
    "lifecycle",
    "live",
    "adopt",
    "forbidden",
    "replace",
    "retain",
    "privileges",
    "adoptRestart",
  ],
  mounts: ["mounts", "pending", "pendingMounts"],
} as const;

/**
 * Every scenario's vmid. Typed by `parts`, and passed whole to `scenarios`, which needs every scenario's: a scenario
 * missing from `parts` fails to compile here, so the split never drops one.
 */
const vmids: { readonly [K in (typeof parts)[keyof typeof parts][number]]: number } = {
  lifecycle: 200,
  live: 201,
  adopt: 202,
  forbidden: 203,
  replace: 204,
  retain: 206,
  privileges: 207,
  mounts: 208,
  adoptRestart: 209,
  pending: 210,
  pendingMounts: 211,
};

/** Registers the tests of `part` against a check stage of the file's own. */
export const checkScenarios = (part: keyof typeof parts) => {
  const stageReady = Deferred.makeUnsafe<Stage>();

  const credentials = (stage: Pick<Stage, "pve">, token: Effect.Effect<Token>) =>
    token.pipe(
      Effect.map((current) => ({
        endpoint: `${stage.pve.url}/api2/json`,
        tokenId: current.tokenId,
        tokenSecret: current.tokenSecret,
      })),
    );

  // The provider's connection, from the stage once `beforeAll` has it, with whichever token `current` holds.
  const connection = Layer.mergeAll(
    Layer.effect(
      Proxmox.Credentials,
      Deferred.await(stageReady).pipe(
        Effect.map((stage) => credentials(stage, Ref.get(stage.current))),
      ),
    ),
    Layer.effect(
      FetchHttpClient.RequestInit,
      Deferred.await(stageReady).pipe(Effect.map((stage) => Check.requestInit(stage.pve))),
    ),
  );

  const { test, beforeAll } = Test.make({
    providers: ProxmoxLxc.providers.pipe(Layer.provide(connection)),
    sidecar: false,
  });

  /** Runs a call as root, past the provider. */
  const asRoot =
    (stage: Pick<Stage, "pve" | "root" | "http">) =>
    <A, E>(effect: Effect.Effect<A, E, Proxmox.Credentials | HttpClient.HttpClient>) =>
      effect.pipe(
        Effect.provideService(HttpClient.HttpClient, stage.http),
        Effect.provideService(Proxmox.Credentials, credentials(stage, Effect.succeed(stage.root))),
        Effect.provideService(FetchHttpClient.RequestInit, Check.requestInit(stage.pve)),
      );

  const environment = beforeAll(
    Effect.gen(function* () {
      const pve = yield* Check.stage();
      const root: Token = { tokenId: Redacted.make(pve.tokenId), tokenSecret: pve.tokenSecret };
      const http = yield* HttpClient.HttpClient;
      const stage = { pve, root, http, current: yield* Ref.make(root) };
      const makeToken = Effect.fnUntraced(function* (name: string) {
        const token = yield* asRoot(stage)(
          Access.postAccessUsersByUseridTokenByTokenid({
            userid: "root@pam",
            tokenid: name,
            privsep: true,
          }),
        );
        return {
          tokenId: Redacted.make(token["full-tokenid"]),
          tokenSecret: Redacted.make(token.value),
        };
      });
      const limited = yield* makeToken("limited");
      const none = yield* makeToken("none");
      const ready: Stage = { ...stage, limited, none };
      yield* asRoot(ready)(
        Access.putAccessAcl({
          path: "/",
          roles: "Administrator",
          tokens: Redacted.value(limited.tokenId),
        }),
      );
      yield* Deferred.succeed(stageReady, ready);

      const outside = yield* Layer.build(LiveNode).pipe(
        Effect.map((context) => Context.get(context, ProxmoxNode)),
        Effect.provideService(Proxmox.Credentials, credentials(ready, Effect.succeed(root))),
        Effect.provideService(FetchHttpClient.RequestInit, Check.requestInit(pve)),
      );
      const guest = (vmid: number) => ({ node: pve.node, vmid });

      const env: Environment = {
        node: pve.node,
        template: pve.template,
        bridge: "vmbr0",
        address: (vmid) => `10.0.2.${vmid % 200}`,
        outside,
        observe: (vmid) =>
          Effect.gen(function* () {
            const config = yield* Lxc.getNodesByNodeLxcByVmidConfig(guest(vmid)).pipe(
              Effect.catchTag("GuestNotFound", () => Effect.undefined),
            );
            if (config === undefined) return undefined;
            const status = yield* Lxc.getNodesByNodeLxcByVmidStatusCurrent(guest(vmid));
            return {
              running: status.status === "running",
              pid:
                Predicate.hasProperty(status, "pid") && typeof status.pid === "number"
                  ? status.pid
                  : undefined,
              memory: (status.maxmem ?? 0) / 1024 / 1024,
              hostname: config.hostname ?? "",
              tags: tags({ ...config }),
            };
          }).pipe(asRoot(ready)),
        denyGuest: (vmid) =>
          asRoot(ready)(
            Access.putAccessAcl({
              path: `/vms/${vmid}`,
              roles: "NoAccess",
              tokens: Redacted.value(limited.tokenId),
            }),
          ).pipe(Effect.andThen(Ref.set(ready.current, limited))),
        denyAll: Ref.set(ready.current, none),
        allowAll: Ref.set(ready.current, root),
      };
      return env;
    }),
    { timeout: 60 * 60_000 },
  );

  // Fresh vmids per run are not needed: every run resumes the stage's snapshot on a throwaway overlay.
  scenarios({ test, environment, vmids, only: parts[part], timeout: 300_000 });
};
