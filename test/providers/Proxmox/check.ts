// Proxmox.Lxc live, against Proxmox VE in QEMU (test/fixtures/ProxmoxVe.ts). The scenarios are split over two test
// files (`parts`), each with its own Proxmox VE, so they run at the same time.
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
import { CertificateAuthority } from "../../../src/lib/Ssh/CertificateAuthority.ts";
import { makeIdentity, SshClient } from "../../../src/lib/Ssh/SshClient.ts";
import { tags } from "../../../src/providers/Proxmox/Config.ts";
import { proxmoxHttpClient } from "../../../src/providers/Proxmox/Http.ts";
import * as ProxmoxLxc from "../../../src/providers/Proxmox/index.ts";
import { LiveNode } from "../../../src/providers/Proxmox/Live.ts";
import { ProxmoxNode } from "../../../src/providers/Proxmox/Node.ts";
import * as Check from "../../fixtures/ProxmoxVe.ts";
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
  /** Root on the node over SSH, with the run's certificates: what bind mounts and devices are set with. */
  readonly ssh: SshClient["Service"];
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
  mounts: ["mounts", "pending", "pendingMounts", "binds"],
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
  binds: 212,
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
    stageReady.pipe(
      Deferred.await,
      Effect.map((stage) => credentials(stage, Ref.get(stage.current))),
      Layer.effect(Proxmox.Credentials),
    ),
    stageReady.pipe(
      Deferred.await,
      Effect.map((stage) => Check.requestInit(stage.pve)),
      Layer.effect(FetchHttpClient.RequestInit),
    ),
    stageReady.pipe(
      Deferred.await,
      Effect.map((stage) => stage.ssh),
      Layer.effect(SshClient),
    ),
  );

  const testOptions = {
    providers: ProxmoxLxc.providers().pipe(Layer.provide(connection)),
    sidecar: false,
  };
  const { test, beforeAll } = Test.make(testOptions);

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
      const pve = yield* Check.stage(`lxc-check-${part}`);
      const root: Token = { tokenId: Redacted.make(pve.tokenId), tokenSecret: pve.tokenSecret };
      const rawHttp = yield* HttpClient.HttpClient;
      const http = rawHttp.pipe(proxmoxHttpClient());
      const authority = yield* CertificateAuthority.makeLocal;
      const reach = yield* pve.trust(authority);
      const identity = yield* makeIdentity({ principals: ["root"], validity: "2 hours" }).pipe(
        Effect.provideService(CertificateAuthority, authority),
      );
      const ssh = yield* SshClient.make({ identity, user: "root", ...reach });
      const stage = { pve, root, http, ssh, current: yield* Ref.make(root) };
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
        Effect.provideService(SshClient, ssh),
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
        auditGuest: (vmid) =>
          asRoot(ready)(
            Access.putAccessAcl({
              path: `/vms/${vmid}`,
              roles: "PVEAuditor",
              tokens: Redacted.value(limited.tokenId),
            }),
          ).pipe(Effect.andThen(Ref.set(ready.current, limited))),
        adminGuest: (vmid) =>
          asRoot(ready)(
            Access.putAccessAcl({
              path: `/vms/${vmid}`,
              roles: "PVEVMAdmin",
              propagate: 0,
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
  scenarios({
    test,
    options: testOptions,
    environment,
    vmids,
    only: parts[part],
    timeout: 300_000,
    concurrency: 3,
  });
};
