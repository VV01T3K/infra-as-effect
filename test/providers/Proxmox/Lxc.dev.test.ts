// Proxmox.Lxc local, in the dev stage: `alchemy dev` runs the same resources on dev-guest containers on this
// computer's Docker. The guests have no network (`none`), search no domain and publish no ports.
import * as Test from "@alchemy.run/test/Bun";
import * as Provider from "alchemy/Provider";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Process from "../../../src/lib/Process.ts";
import { tags } from "../../../src/providers/Proxmox/Config.ts";
import { ProxmoxForbidden } from "../../../src/providers/Proxmox/Errors.ts";
import * as ProxmoxLxc from "../../../src/providers/Proxmox/index.ts";
import { containerName, LocalNode } from "../../../src/providers/Proxmox/Local.ts";
import { LxcGuest, LxcGuestProvider } from "../../../src/providers/Proxmox/LxcGuest.ts";
import { LxcRestart, LxcRestartProvider } from "../../../src/providers/Proxmox/LxcRestart.ts";
import { type Guest, ProxmoxNode } from "../../../src/providers/Proxmox/Node.ts";
import * as FixtureStack from "../../fixtures/Stack.ts";
import { type Environment, scenarios } from "./scenarios.ts";

// Container names carry the node: one per checkout, so checkouts never share a guest.
const nodeName = Effect.map(FixtureStack.worktree, (worktree) => `dev${worktree}`);

/** Paths the local token is denied, as a deeper Proxmox VE permission that replaces the inherited one. */
const denied = Ref.makeUnsafe<ReadonlyArray<string>>([]);

/** Paths the local token may only read, as PVEAuditor there. */
const audited = Ref.makeUnsafe<ReadonlyArray<string>>([]);

/** Fails as Proxmox VE does when the token is denied the guest's path, or may only read it and `change`s. */
const check = (guest: Guest, operation: string, change = true) =>
  Effect.gen(function* () {
    const guestPath = `/vms/${guest.vmid}`;
    const paths = yield* Ref.get(denied);
    const readOnly = yield* Ref.get(audited);
    const refused = paths.includes(guestPath) || paths.includes("/vms");
    if (!refused && !(change && readOnly.includes(guestPath))) return yield* Effect.void;
    return yield* ProxmoxForbidden.make({
      node: guest.node,
      operation: `${operation} of guest ${guest.vmid}`,
      reason: `Permission check failed (${guestPath}, ${refused ? "VM.Audit" : "VM.Config.Disk"})`,
    });
  });

/** The local node, refusing calls on the guests of denied paths as Proxmox VE does. */
const refusingNode = Layer.effect(
  ProxmoxNode,
  Effect.gen(function* () {
    const local = yield* ProxmoxNode;
    return ProxmoxNode.of({
      privileges: (name, path) =>
        Effect.all([Ref.get(denied), Ref.get(audited)], { concurrency: 1 }).pipe(
          Effect.flatMap(([paths, readOnly]) =>
            paths.includes(path)
              ? Effect.succeed(new Set<string>())
              : readOnly.includes(path)
                ? Effect.succeed(new Set(["VM.Audit"]))
                : local.privileges(name, path),
          ),
        ),
      config: (guest, options) =>
        check(guest, "reading the configuration", false).pipe(
          Effect.andThen(local.config(guest, options)),
        ),
      pending: (guest) =>
        check(guest, "reading the pending changes", false).pipe(
          Effect.andThen(local.pending(guest)),
        ),
      status: (guest) =>
        check(guest, "reading the status", false).pipe(Effect.andThen(local.status(guest))),
      address: local.address,
      create: (guest, template, config) =>
        check(guest, "creating").pipe(Effect.andThen(local.create(guest, template, config))),
      update: (guest, set, remove, revert, digest) =>
        check(guest, "changing the configuration").pipe(
          Effect.andThen(local.update(guest, set, remove, revert, digest)),
        ),
      resize: (guest, disk, size) =>
        check(guest, `resizing ${disk}`).pipe(Effect.andThen(local.resize(guest, disk, size))),
      start: (guest) => check(guest, "starting").pipe(Effect.andThen(local.start(guest))),
      reboot: (guest) => check(guest, "restarting").pipe(Effect.andThen(local.reboot(guest))),
      stop: (guest) => check(guest, "shutting down").pipe(Effect.andThen(local.stop(guest))),
      destroy: (guest) => check(guest, "deleting").pipe(Effect.andThen(local.destroy(guest))),
    });
  }),
).pipe(Layer.provide(LocalNode));

// The local providers of `ProxmoxLxc.providers()`, on the refusing node.
const providers = Layer.effect(
  ProxmoxLxc.Providers,
  Provider.collection([LxcGuest, LxcRestart]),
).pipe(
  Layer.provide(Layer.mergeAll(LxcGuestProvider, LxcRestartProvider)),
  Layer.provide(refusingNode),
);

const testOptions = { providers, sidecar: false };
const { test, beforeAll, afterAll } = Test.make(testOptions);

const Inspected = Schema.Struct({
  State: Schema.Struct({ Running: Schema.Boolean, Pid: Schema.Int }),
  HostConfig: Schema.Struct({ Memory: Schema.Int }),
});

const ConfigFile = Schema.Struct({ config: Schema.Record(Schema.String, Schema.String) });

const docker = (args: ReadonlyArray<string>) => Process.exec("docker", args);

/** Every guest container of this worktree's node: what a failed or killed run left behind. */
const removeGuests = Effect.gen(function* () {
  const node = yield* nodeName;
  const left = yield* docker([
    "ps",
    "--all",
    "--quiet",
    "--filter",
    `label=infra-as-effect.proxmox.node=${node}`,
  ]);
  const ids = Arr.filter(Str.split(Str.trim(left.stdout), /\s+/), Str.isNonEmpty);
  if (ids.length > 0) yield* docker(["rm", "--force", "--volumes", ...ids]);
});

const environment = beforeAll(
  Effect.gen(function* () {
    yield* removeGuests;
    const node = yield* nodeName;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const outside = yield* Layer.build(LocalNode).pipe(
      Effect.map((context) => Context.get(context, ProxmoxNode)),
    );
    const env: Environment = {
      node,
      template: "local:vztmpl/dev-guest",
      bridge: "vmbr0",
      // The guests have no network here: no address to reach, and never the lab one their props set.
      address: () => undefined,
      outside,
      observe: (vmid) =>
        Effect.gen(function* () {
          const name = containerName({ node, vmid });
          const inspected = yield* docker(["inspect", "--format", "{{json .}}", name]);
          if (inspected.exitCode !== 0) return undefined;
          const container = yield* Schema.decodeEffect(Schema.fromJsonString(Inspected))(
            Str.trim(inspected.stdout),
          );
          const running = container.State.Running;
          const hostname = running ? yield* docker(["exec", name, "hostname"]) : undefined;
          const file = running
            ? yield* docker(["exec", name, "cat", "/etc/pve-lxc.json"])
            : undefined;
          const config =
            file === undefined
              ? {}
              : (yield* Schema.decodeEffect(Schema.fromJsonString(ConfigFile))(file.stdout)).config;
          return {
            running,
            pid: running ? container.State.Pid : undefined,
            memory: container.HostConfig.Memory / 1024 / 1024,
            hostname: Str.trim(hostname?.stdout ?? ""),
            tags: tags(config),
          };
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
      denyGuest: (vmid) => Ref.set(denied, [`/vms/${vmid}`]),
      auditGuest: (vmid) => Ref.set(audited, [`/vms/${vmid}`]),
      adminGuest: (vmid) =>
        Ref.update(
          audited,
          Arr.filter((path) => path !== `/vms/${vmid}`),
        ),
      denyAll: Ref.set(denied, ["/vms", "/storage", "/sdn/zones/localnetwork"]),
      allowAll: Ref.set(denied, []).pipe(Effect.andThen(Ref.set(audited, []))),
    };
    return env;
  }),
  { timeout: 300_000 },
);

afterAll(removeGuests);

scenarios({
  test,
  options: testOptions,
  environment,
  vmids: {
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
  },
  // The check stage's budget: a scenario stops and restarts guests several times.
  timeout: 300_000,
  concurrency: 3,
});
