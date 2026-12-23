/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// The Proxmox.Lxc tests, shared by live (Proxmox VE's API) and local (dev-guest containers). Each file supplies an
// Environment: where guests go, and how a test sees them without the provider.
import bun, { expect } from "bun:test";
import type * as Test from "@alchemy.run/test/Bun";
import * as Core from "@alchemy.run/test/Core";
import { adopt, OwnedBySomeoneElse } from "alchemy/AdoptPolicy";
import { DestroyError } from "alchemy/Apply";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as State from "alchemy/State";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Semaphore from "effect/Semaphore";
import * as Str from "effect/String";
import { createConfig, type Observed } from "../../../src/providers/Proxmox/Config.ts";
import * as Proxmox from "../../../src/providers/Proxmox/index.ts";
import type { ProxmoxNode } from "../../../src/providers/Proxmox/Node.ts";
import { actions } from "../../fixtures/Plan.ts";

/** A guest as a test sees it, past the provider. */
export interface Observation {
  readonly running: boolean;
  /** The container's init process: a restart gives it a new one. */
  readonly pid: number | undefined;
  /** The memory limit the running container has, in MiB. */
  readonly memory: number;
  readonly hostname: string;
  readonly tags: ReadonlyArray<string>;
}

export interface Environment {
  readonly node: string;
  readonly template: string;
  readonly bridge: string;
  /** The guest's status and limits, or `undefined` when it does not exist. */
  readonly observe: (vmid: number) => Effect.Effect<Observation | undefined, unknown>;
  /** The `address` a guest at `vmid` reports: where this computer reaches it, never a lab address in the dev stage. */
  readonly address: (vmid: number) => string | undefined;
  /** The stage's node, with every privilege: for guests made and removed without the stack. */
  readonly outside: ProxmoxNode["Service"];
  /** From now on the token may not see `/vms/<vmid>`: a deeper permission that replaces the inherited one. */
  readonly denyGuest: (vmid: number) => Effect.Effect<void, unknown>;
  /** From now on the token may only read `/vms/<vmid>` (PVEAuditor there): every change to that guest is refused. */
  readonly auditGuest: (vmid: number) => Effect.Effect<void, unknown>;
  /** From now on the token may also administer `/vms/<vmid>` (PVEVMAdmin there, granted without propagation). */
  readonly adminGuest: (vmid: number) => Effect.Effect<void, unknown>;
  /** From now on the token has no privileges at all. */
  readonly denyAll: Effect.Effect<void, unknown>;
  /** From now on the token has every privilege again. */
  readonly allowAll: Effect.Effect<void, unknown>;
}

type Harness = ReturnType<typeof Test.make>;

const props = (
  environment: Environment,
  vmid: number,
  overrides: Partial<Proxmox.LxcProps> = {},
): Proxmox.LxcProps => ({
  node: environment.node,
  vmid,
  hostname: `guest-${vmid}`,
  template: environment.template,
  memory: 256,
  disk: 1,
  network: { bridge: environment.bridge, address: `10.0.2.${vmid % 200}/24`, gateway: "10.0.2.2" },
  ...overrides,
});

const exists = (environment: Environment, vmid: number) =>
  environment.observe(vmid).pipe(Effect.map((observation) => observation !== undefined));

const observed = (environment: Environment, vmid: number) =>
  environment.observe(vmid).pipe(Effect.flatMap(Effect.fromNullishOr));

/** The value of the mount point key whose volume is mounted at `path`. */
const mountAt = (config: Observed | undefined, path: string) =>
  Arr.findFirst(
    Record.toEntries(config ?? {}),
    ([key, value]) =>
      /^mp\d+$/.test(key) &&
      typeof value === "string" &&
      Str.split(value, ",").includes(`mp=${path}`),
  ).pipe(
    Option.map(([, value]) => String(value)),
    Option.getOrUndefined,
  );

/** The mount point key whose volume is mounted at `path`, e.g. `mp0`. */
const mountKeyAt = (config: Observed | undefined, path: string) =>
  Arr.findFirst(
    Record.toEntries(config ?? {}),
    ([key, value]) =>
      /^mp\d+$/.test(key) &&
      typeof value === "string" &&
      Str.split(value, ",").includes(`mp=${path}`),
  ).pipe(
    Option.map(([key]) => key),
    Option.getOrElse(() => ""),
  );

/** The volume mounted at `path`, e.g. `local-lvm:vm-200-disk-1`. */
const volumeAt = (config: Observed | undefined, path: string) =>
  Option.fromNullishOr(mountAt(config, path)).pipe(
    Option.map((mount) => Str.split(mount, ",")[0]),
    Option.getOrUndefined,
  );

/** A delete failed, and because the token was refused, not for another reason. */
const expectForbiddenDelete = (error: unknown) => {
  expect(error).toBeInstanceOf(DestroyError);
  expect(error instanceof DestroyError ? error.message : "").toContain("ProxmoxForbidden");
};

/** Creates and starts a guest without the stack, as someone else's. */
const createOutside = (environment: Environment, vmid: number) =>
  Effect.gen(function* () {
    const guest = { node: environment.node, vmid };
    const config = createConfig(
      props(environment, vmid, { hostname: `theirs-${vmid}`, memory: 512 }),
    );
    yield* environment.outside.create(guest, environment.template, config);
    yield* environment.outside.start(guest);
  });

/** Deletes a guest without the stack. */
const destroyOutside = (environment: Environment, vmid: number) =>
  Effect.gen(function* () {
    const guest = { node: environment.node, vmid };
    const status = yield* environment.outside.status(guest);
    if (status.running) yield* environment.outside.stop(guest);
    yield* environment.outside.destroy(guest);
  });

/** Drops every state row of the stack, as a lost state file would. */
const loseState = (stack: {
  readonly name: string;
  readonly stage: string;
  readonly state: Layer.Layer<State.State>;
}) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(stack.state);
    const store = yield* Context.get(context, State.State);
    yield* store.deleteStack({ stack: stack.name, stage: stack.stage });
  }).pipe(Effect.scoped);

/** One vmid per test, so a failed test's guest never meets another test. */
export interface Vmids {
  readonly lifecycle: number;
  readonly live: number;
  readonly adopt: number;
  readonly forbidden: number;
  readonly replace: number;
  readonly retain: number;
  readonly privileges: number;
  readonly mounts: number;
  readonly adoptRestart: number;
  readonly pending: number;
  readonly pendingMounts: number;
  readonly binds: number;
}

export type Scenario = keyof Vmids;

/** Scenarios that mutate shared token or ACL state and must never overlap any other scenario. */
const exclusiveScenarios: ReadonlySet<Scenario> = new Set(["forbidden", "privileges", "binds"]);

const deadlineMarginMs = 5_000;

export const scenarios = ({
  test,
  options,
  environment,
  vmids,
  only,
  timeout,
  concurrency = 1,
}: {
  readonly test: Harness["test"];
  /** Passed to `Test.make`: needed to run independent scenarios concurrently with private scratch stacks. */
  readonly options?: Core.MakeOptions;
  readonly environment: Effect.Effect<Environment, unknown>;
  readonly vmids: Vmids;
  /** The scenarios this file runs; every one when left out. */
  readonly only?: ReadonlyArray<Scenario>;
  readonly timeout: number;
  /** Max independent scenarios to run concurrently; exclusive ACL/token scenarios always run alone. */
  readonly concurrency?: number;
}) => {
  const limit = Math.max(1, concurrency);
  const semaphore = Semaphore.makeUnsafe(limit);
  const concurrent: Array<Parameters<Harness["test"]["provider"]>> = [];
  const exclusive: Array<Parameters<Harness["test"]["provider"]>> = [];

  /** Collects `scenario` if this file runs it; independent scenarios register before exclusive ones. */
  const provider = (scenario: Scenario, ...args: Parameters<Harness["test"]["provider"]>) => {
    if (only !== undefined && !only.includes(scenario)) return;
    if (options !== undefined && limit > 1 && !exclusiveScenarios.has(scenario)) {
      concurrent.push(args);
    } else {
      exclusive.push(args);
    }
  };

  provider(
    "lifecycle",
    "creates and starts a guest, plans nothing the second time, and destroys it",
    (stack) =>
      Effect.gen(function* () {
        const env = yield* environment;
        const vmid = vmids.lifecycle;
        const guest = Proxmox.Lxc("guest", props(env, vmid)).pipe(RemovalPolicy.destroy());
        yield* stack.destroy();

        const first = yield* stack.plan(guest);
        expect(actions(first)).toEqual({ guest: "create", "guest-restart": "create" });
        const { ownerTag, ...output } = yield* stack.deploy(guest);
        expect(output).toEqual({
          node: env.node,
          vmid,
          hostname: `guest-${vmid}`,
          address: env.address(vmid),
        });
        expect(ownerTag).toMatch(/^iae-[0-9a-f]{16}$/);
        const created = yield* observed(env, vmid);
        expect(created.running).toBe(true);
        expect(created.memory).toBe(256);
        expect(created.hostname).toBe(`guest-${vmid}`);

        const again = yield* stack.plan(guest);
        expect(actions(again)).toEqual({ guest: "noop", "guest-restart": "noop" });

        // Someone else's guest took the vmid since: a new guest for the resource, which the adoption gate refuses
        // unless adopted. Refused, the stack neither changes nor deletes it.
        yield* destroyOutside(env, vmid);
        yield* createOutside(env, vmid);
        const theirs = yield* observed(env, vmid);
        const taken = yield* stack.plan(guest);
        expect(actions(taken)["guest"]).toBe("replace");
        const refused: unknown = yield* Effect.flip(stack.deploy(guest));
        expect(refused).toBeInstanceOf(OwnedBySomeoneElse);
        const untouched = yield* observed(env, vmid);
        expect(untouched).toEqual(theirs);

        // Adopted, as the refusal says: taken over in place, the same guest.
        yield* stack.deploy(guest.pipe(adopt(true)));
        const adopted = yield* observed(env, vmid);
        expect(adopted.hostname).toBe(`guest-${vmid}`);
        expect(adopted.pid).toBe(theirs.pid);
        const converged = yield* stack.plan(guest);
        expect(actions(converged)).toEqual({ guest: "noop", "guest-restart": "noop" });

        // Another guest takes the vmid again: removing the stack deletes nothing of it.
        yield* destroyOutside(env, vmid);
        yield* createOutside(env, vmid);
        const retaken = yield* observed(env, vmid);
        yield* stack.destroy();
        const kept = yield* observed(env, vmid);
        expect(kept).toEqual(retaken);
        yield* destroyOutside(env, vmid);
      }),
    { timeout },
  );

  provider(
    "live",
    "applies memory and a new mount point to a running guest without a restart, and restarts for a feature as a step of its own",
    (stack) =>
      Effect.gen(function* () {
        const env = yield* environment;
        const vmid = vmids.live;
        const guest = (overrides: Partial<Proxmox.LxcProps>) =>
          Proxmox.Lxc("guest", props(env, vmid, overrides)).pipe(RemovalPolicy.destroy());
        yield* stack.destroy();
        yield* stack.deploy(guest({}));
        const before = yield* observed(env, vmid);

        const memory = yield* stack.plan(guest({ memory: 384 }));
        expect(actions(memory)).toEqual({ guest: "update", "guest-restart": "noop" });
        yield* stack.deploy(guest({ memory: 384 }));
        const afterMemory = yield* observed(env, vmid);
        expect(afterMemory.memory).toBe(384);
        expect(afterMemory.running).toBe(true);
        // The same init process: the guest did not restart.
        expect(afterMemory.pid).toBe(before.pid);

        // A new mount point and a new address: the running container has both, with nothing pending.
        const mount = { path: "/srv/data", storage: "local-lvm", size: 1 };
        const network = {
          bridge: env.bridge,
          address: `10.0.2.${(vmid % 200) + 100}/24`,
          gateway: "10.0.2.2",
        };
        const live = { memory: 384, mountPoints: [mount], network };
        const mounted = yield* stack.plan(guest(live));
        expect(actions(mounted)).toEqual({ guest: "update", "guest-restart": "noop" });
        yield* stack.deploy(guest(live));
        const afterMount = yield* observed(env, vmid);
        expect(afterMount.pid).toBe(before.pid);
        const running = yield* env.outside.config({ node: env.node, vmid }, { current: true });
        expect(running?.["mp0"]).toContain("mp=/srv/data");
        expect(running?.["net0"]).toContain(`ip=${network.address}`);
        const waiting = yield* env.outside.pending({ node: env.node, vmid });
        expect(waiting).toEqual([]);

        const nesting = { ...live, features: { nesting: true } };
        const restart = yield* stack.plan(guest(nesting));
        expect(actions(restart)).toEqual({ guest: "update", "guest-restart": "update" });
        yield* stack.deploy(guest(nesting));
        const restarted = yield* observed(env, vmid);
        expect(restarted.running).toBe(true);
        expect(restarted.pid).not.toBe(before.pid);

        const settled = yield* stack.plan(guest(nesting));
        expect(actions(settled)).toEqual({ guest: "noop", "guest-restart": "noop" });
        yield* stack.destroy();
        const gone = yield* exists(env, vmid);
        expect(gone).toBe(false);
      }),
    { timeout },
  );

  provider(
    "adopt",
    "takes over an existing guest only when adopted, and finds it again after the state is lost",
    (stack) =>
      Effect.gen(function* () {
        const env = yield* environment;
        const vmid = vmids.adopt;
        yield* stack.destroy();
        yield* createOutside(env, vmid);
        const theirs = yield* observed(env, vmid);
        const guest = Proxmox.Lxc("guest", props(env, vmid)).pipe(RemovalPolicy.destroy());

        const refused: unknown = yield* Effect.flip(stack.deploy(guest));
        expect(refused).toBeInstanceOf(OwnedBySomeoneElse);
        const untouched = yield* observed(env, vmid);
        expect(untouched).toEqual(theirs);

        yield* stack.deploy(guest.pipe(adopt(true)));
        const adopted = yield* observed(env, vmid);
        // Changed in place, as any update: the same guest, not a second one.
        expect(adopted.hostname).toBe(`guest-${vmid}`);
        expect(adopted.memory).toBe(256);
        expect(adopted.pid).toBe(theirs.pid);
        expect(adopted.tags).toHaveLength(1);

        // The state is lost: the guest carries the resource's tag, so it is found again, not created twice.
        yield* loseState(stack);
        const rebuilt = yield* stack.plan(guest);
        // Found by its tag and taken back into the state: no create, no second guest.
        expect(actions(rebuilt)).toEqual({ guest: "adopted", "guest-restart": "create" });
        yield* stack.deploy(guest);
        const same = yield* observed(env, vmid);
        expect(same.pid).toBe(theirs.pid);
        const settled = yield* stack.plan(guest);
        expect(actions(settled)).toEqual({ guest: "noop", "guest-restart": "noop" });

        yield* stack.destroy();
        const gone = yield* exists(env, vmid);
        expect(gone).toBe(false);
      }),
    { timeout },
  );

  provider(
    "forbidden",
    "a guest the token may not read fails the plan loudly; nothing is created, replaced or deleted, nor taken over after",
    (stack) =>
      Effect.gen(function* () {
        const env = yield* environment;
        const vmid = vmids.forbidden;
        const guest = Proxmox.Lxc("guest", props(env, vmid)).pipe(RemovalPolicy.destroy());
        yield* stack.destroy();
        yield* stack.deploy(guest);
        const before = yield* observed(env, vmid);

        yield* env.denyGuest(vmid);
        const plan: unknown = yield* Effect.flip(stack.plan(guest));
        expect(plan).toBeInstanceOf(Proxmox.ProxmoxForbidden);
        const deploy: unknown = yield* Effect.flip(stack.deploy(guest));
        expect(deploy).toBeInstanceOf(Proxmox.ProxmoxForbidden);
        // Removed from the stack, with the destroy policy: the delete refuses to count a forbidden guest as gone.
        const removal: unknown = yield* Effect.flip(stack.deploy(Effect.void));
        expectForbiddenDelete(removal);
        const destroy: unknown = yield* Effect.flip(stack.destroy());
        expectForbiddenDelete(destroy);

        yield* env.allowAll;
        const after = yield* observed(env, vmid);
        expect(after.pid).toBe(before.pid);
        // The refused delete left the guest's state row half-deleted, so the engine plans to create it again. The
        // create observes first: it finds the guest and keeps it, never making a second one.
        const recovered = yield* stack.plan(guest);
        expect(actions(recovered)).toEqual({ guest: "create", "guest-restart": "create" });
        yield* stack.deploy(guest);
        const kept = yield* observed(env, vmid);
        expect(kept.pid).toBe(before.pid);
        const settled = yield* stack.plan(guest);
        expect(actions(settled)).toEqual({ guest: "noop", "guest-restart": "noop" });

        // Half-deleted again, and then someone else's guest takes the vmid: the create that redoes the removal is
        // refused like any other, and leaves their guest alone; the stack's removal deletes nothing of it.
        yield* env.denyGuest(vmid);
        yield* Effect.flip(stack.deploy(Effect.void));
        yield* env.allowAll;
        yield* destroyOutside(env, vmid);
        yield* createOutside(env, vmid);
        const theirs = yield* observed(env, vmid);
        const taken: unknown = yield* Effect.flip(stack.deploy(guest));
        expect(taken).toBeInstanceOf(OwnedBySomeoneElse);
        const untouched = yield* observed(env, vmid);
        expect(untouched).toEqual(theirs);
        yield* stack.destroy();
        const left = yield* observed(env, vmid);
        expect(left).toEqual(theirs);
        yield* destroyOutside(env, vmid);
        const gone = yield* exists(env, vmid);
        expect(gone).toBe(false);
      }).pipe(
        Effect.ensuring(Effect.orDie(environment.pipe(Effect.flatMap((env) => env.allowAll)))),
      ),
    { timeout },
  );

  provider(
    "replace",
    "a change that needs a new guest fails the plan unless replacement is allowed",
    (stack) =>
      Effect.gen(function* () {
        const env = yield* environment;
        const vmid = vmids.replace;
        const guest = (overrides: Partial<Proxmox.LxcProps>) =>
          Proxmox.Lxc("guest", props(env, vmid, { disk: 2, ...overrides })).pipe(
            RemovalPolicy.destroy(),
          );
        yield* stack.destroy();
        yield* stack.deploy(guest({}));
        const before = yield* observed(env, vmid);

        const privileged: unknown = yield* Effect.flip(stack.plan(guest({ unprivileged: false })));
        expect(privileged).toBeInstanceOf(Proxmox.ReplacementRequired);
        const smaller: unknown = yield* Effect.flip(stack.deploy(guest({ disk: 1 })));
        expect(smaller).toBeInstanceOf(Proxmox.ReplacementRequired);
        const moved: unknown = yield* Effect.flip(stack.plan(guest({ vmid: vmid + 1 })));
        expect(moved).toBeInstanceOf(Proxmox.ReplacementRequired);
        // A new template only seeds new guests: no change.
        const template = yield* stack.plan(guest({ template: `${env.template}-newer` }));
        expect(actions(template)).toEqual({ guest: "noop", "guest-restart": "noop" });

        const allowed = yield* stack.plan(guest({ unprivileged: false, allowReplacement: true }));
        expect(actions(allowed)).toEqual({ guest: "replace", "guest-restart": "update" });
        const after = yield* observed(env, vmid);
        expect(after.pid).toBe(before.pid);
        yield* stack.destroy();
        const gone = yield* exists(env, vmid);
        expect(gone).toBe(false);
      }),
    { timeout },
  );

  provider(
    "retain",
    "a deploy that would remove a guest is refused, and leaves it running",
    (stack) =>
      Effect.gen(function* () {
        const env = yield* environment;
        const vmid = vmids.retain;
        yield* stack.destroy();
        yield* stack.deploy(Proxmox.Lxc("guest", props(env, vmid)));
        const before = yield* observed(env, vmid);
        const refused: unknown = yield* Effect.flip(stack.deploy(Effect.void));
        expect(refused).toBeInstanceOf(RemovalPolicy.ProtectedResource);
        const after = yield* observed(env, vmid);
        expect(after.pid).toBe(before.pid);
        // On purpose, it takes two deploys: one that lifts the protection, one that removes.
        yield* stack.deploy(Proxmox.Lxc("guest", props(env, vmid)).pipe(RemovalPolicy.destroy()));
        yield* stack.destroy();
        const gone = yield* exists(env, vmid);
        expect(gone).toBe(false);
      }),
    { timeout },
  );

  provider(
    "privileges",
    "a token without the privileges a guest needs fails before anything is read or changed",
    (stack) =>
      Effect.gen(function* () {
        const env = yield* environment;
        const vmid = vmids.privileges;
        yield* stack.destroy();
        yield* env.denyAll;
        const error: unknown = yield* Effect.flip(
          stack.plan(Proxmox.Lxc("guest", props(env, vmid))),
        );
        expect(error).toBeInstanceOf(Proxmox.InsufficientPrivileges);
        expect(String(error)).toContain("/vms VM.Audit");
        yield* env.allowAll;
        const gone = yield* exists(env, vmid);
        expect(gone).toBe(false);
      }).pipe(
        Effect.ensuring(Effect.orDie(environment.pipe(Effect.flatMap((env) => env.allowAll)))),
      ),
    { timeout },
  );
  provider(
    "mounts",
    "keeps each mount point's volume when one before it is removed, and applies a backup flag without a restart",
    (stack) =>
      Effect.gen(function* () {
        const env = yield* environment;
        const vmid = vmids.mounts;
        const id = { node: env.node, vmid };
        const a = { path: "/srv/a", storage: "local-lvm", size: 1 };
        const b = { path: "/srv/b", storage: "local-lvm", size: 1 };
        const guest = (mountPoints: ReadonlyArray<Proxmox.MountPoint>) =>
          Proxmox.Lxc("guest", props(env, vmid, { mountPoints })).pipe(RemovalPolicy.destroy());
        yield* stack.destroy();
        yield* stack.deploy(guest([a, b]));
        const first = yield* env.outside.config(id, { current: true });
        const volumeA = volumeAt(first, "/srv/a");
        const volumeB = volumeAt(first, "/srv/b");
        expect(volumeA).toBeDefined();
        expect(volumeB).toBeDefined();
        // Someone mounts /srv/b read-only: an option the props do not describe, which stays.
        const keyB = mountKeyAt(first, "/srv/b");
        yield* env.outside.update(
          id,
          { [keyB]: `${mountAt(first, "/srv/b") ?? ""},ro=1` },
          [],
          [],
          undefined,
        );
        yield* env.outside.reboot(id);
        const before = yield* observed(env, vmid);

        // The backup flag applies to the running guest at once.
        const backup = [a, { ...b, backup: true }];
        const flagged = yield* stack.plan(guest(backup));
        expect(actions(flagged)).toEqual({ guest: "update", "guest-restart": "noop" });
        yield* stack.deploy(guest(backup));
        const afterFlag = yield* observed(env, vmid);
        expect(afterFlag.pid).toBe(before.pid);
        const running = yield* env.outside.config(id, { current: true });
        expect(mountAt(running, "/srv/b")).toContain("backup=1");
        expect(mountAt(running, "/srv/b")).toContain("ro=1");

        // Removing the first mount point detaches its volume at the restart; /srv/b keeps its own.
        const removal = yield* stack.plan(guest([{ ...b, backup: true }]));
        expect(actions(removal)).toEqual({ guest: "update", "guest-restart": "update" });
        yield* stack.deploy(guest([{ ...b, backup: true }]));
        const after = yield* env.outside.config(id, { current: true });
        expect(volumeAt(after, "/srv/b")).toBe(volumeB);
        expect(mountAt(after, "/srv/a")).toBeUndefined();
        // Proxmox VE keeps the detached volume as an unused disk.
        expect(Record.values(after ?? {})).toContain(volumeA);
        const settled = yield* stack.plan(guest([{ ...b, backup: true }]));
        expect(actions(settled)).toEqual({ guest: "noop", "guest-restart": "noop" });
        yield* stack.destroy();
        const gone = yield* exists(env, vmid);
        expect(gone).toBe(false);
      }),
    { timeout },
  );

  provider(
    "binds",
    "mounts a machine's directory and passes a device in, adds one to a running guest at once, and changes or removes one at a restart",
    (stack) =>
      Effect.gen(function* () {
        const env = yield* environment;
        const vmid = vmids.binds;
        const id = { node: env.node, vmid };
        // Directories every Proxmox VE machine and dev guest has.
        const srv = { source: "/srv", path: "/mnt/srv" };
        const opt = { source: "/opt", path: "/mnt/opt", readOnly: true };
        const tun = { path: "/dev/net/tun" };
        const guest = (
          bindMounts: ReadonlyArray<Proxmox.BindMount>,
          devices: ReadonlyArray<Proxmox.Device>,
        ) =>
          Proxmox.Lxc("guest", props(env, vmid, { bindMounts, devices })).pipe(
            RemovalPolicy.destroy(),
          );
        yield* stack.destroy();
        yield* stack.deploy(guest([srv], [tun]));
        const first = yield* env.outside.config(id, { current: true });
        expect(mountAt(first, "/mnt/srv")).toBe("/srv,mp=/mnt/srv");
        expect(Record.values(first ?? {})).toContain("/dev/net/tun");
        const before = yield* observed(env, vmid);
        expect(before.running).toBe(true);

        // A token that may only read the guest changes no bind mount, though root on the machine could.
        yield* env.auditGuest(vmid);
        const refused: unknown = yield* Effect.flip(stack.deploy(guest([srv, opt], [tun])));
        expect(refused).toBeInstanceOf(Proxmox.ProxmoxForbidden);
        const unchanged = yield* env.outside.config(id, { current: false });
        expect(mountAt(unchanged, "/mnt/opt")).toBeUndefined();

        // Another bind mount reaches the running guest at once, for a token granted the guest alone.
        yield* env.adminGuest(vmid);
        const added = yield* stack.plan(guest([srv, opt], [tun]));
        expect(actions(added)).toEqual({ guest: "update", "guest-restart": "noop" });
        yield* stack.deploy(guest([srv, opt], [tun]));
        yield* env.allowAll;
        const afterAdd = yield* observed(env, vmid);
        expect(afterAdd.pid).toBe(before.pid);
        const running = yield* env.outside.config(id, { current: true });
        expect(mountAt(running, "/mnt/opt")).toBe("/opt,mp=/mnt/opt,ro=1");

        // Making one read-only, and taking the device away, wait for the restart step.
        const changed = [{ ...srv, readOnly: true }, opt];
        const restart = yield* stack.plan(guest(changed, []));
        expect(actions(restart)).toEqual({ guest: "update", "guest-restart": "update" });
        yield* stack.deploy(guest(changed, []));
        const afterRestart = yield* observed(env, vmid);
        expect(afterRestart.pid).not.toBe(before.pid);
        const restarted = yield* env.outside.config(id, { current: true });
        expect(mountAt(restarted, "/mnt/srv")).toBe("/srv,mp=/mnt/srv,ro=1");
        expect(Record.values(restarted ?? {})).not.toContain("/dev/net/tun");
        const waiting = yield* env.outside.pending(id);
        expect(waiting).toEqual([]);

        const settled = yield* stack.plan(guest(changed, []));
        expect(actions(settled)).toEqual({ guest: "noop", "guest-restart": "noop" });
        yield* stack.destroy();
        const gone = yield* exists(env, vmid);
        expect(gone).toBe(false);
      }),
    { timeout },
  );

  provider(
    "adoptRestart",
    "adopting a running guest that needs a restart restarts it in the restart step; the next plan is empty",
    (stack) =>
      Effect.gen(function* () {
        const env = yield* environment;
        const vmid = vmids.adoptRestart;
        yield* stack.destroy();
        yield* createOutside(env, vmid);
        const theirs = yield* observed(env, vmid);
        const guest = Proxmox.Lxc("guest", props(env, vmid, { console: "shell" })).pipe(
          adopt(true),
          RemovalPolicy.destroy(),
        );
        const plan = yield* stack.plan(guest);
        expect(actions(plan)).toEqual({ guest: "adopted", "guest-restart": "create" });
        yield* stack.deploy(guest);
        const adopted = yield* observed(env, vmid);
        expect(adopted.running).toBe(true);
        expect(adopted.pid).not.toBe(theirs.pid);
        const waiting = yield* env.outside.pending({ node: env.node, vmid });
        expect(waiting).toEqual([]);
        const settled = yield* stack.plan(guest);
        expect(actions(settled)).toEqual({ guest: "noop", "guest-restart": "noop" });
        yield* stack.destroy();
        const gone = yield* exists(env, vmid);
        expect(gone).toBe(false);
      }),
    { timeout },
  );

  provider(
    "pending",
    "a pending change keeps a resize made after it, and setting a pending key back to its value drops it",
    (stack) =>
      Effect.gen(function* () {
        const env = yield* environment;
        const vmid = vmids.pending;
        const id = { node: env.node, vmid };
        yield* stack.destroy();
        yield* stack.deploy(
          Proxmox.Lxc(
            "guest",
            props(env, vmid, { mountPoints: [{ path: "/srv/a", storage: "local-lvm", size: 1 }] }),
          ).pipe(RemovalPolicy.destroy()),
        );
        const current = yield* env.outside.config(id, { current: true });
        const mount = mountAt(current, "/srv/a") ?? "";
        // A new path waits for the restart; the resize applies at once, and the restart keeps it.
        yield* env.outside.update(
          id,
          { mp0: Str.replace("mp=/srv/a", "mp=/srv/b")(mount) },
          [],
          [],
          undefined,
        );
        const waiting = yield* env.outside.pending(id);
        expect(Arr.map(waiting, (item) => item.key)).toEqual(["mp0"]);
        yield* env.outside.resize(id, "mp0", "2G");
        yield* env.outside.reboot(id);
        const resized = yield* env.outside.config(id, { current: true });
        expect(mountAt(resized, "/srv/b")).toContain("size=2G");

        // Someone sets a feature that waits for a restart; the deploy sets it back, which drops it.
        const guest = Proxmox.Lxc(
          "guest",
          props(env, vmid, { mountPoints: [{ path: "/srv/b", storage: "local-lvm", size: 2 }] }),
        ).pipe(RemovalPolicy.destroy());
        yield* env.outside.update(id, { features: "nesting=1" }, [], [], undefined);
        const feature = yield* env.outside.pending(id);
        expect(Arr.map(feature, (item) => item.key)).toEqual(["features"]);
        yield* stack.deploy(guest);
        const left = yield* env.outside.pending(id);
        expect(left).toEqual([]);
        const settled = yield* stack.plan(guest);
        expect(actions(settled)).toEqual({ guest: "noop", "guest-restart": "noop" });

        // Someone moves the volume at /srv/b elsewhere, then detaches it, without a restart: each time the deploy
        // takes the change back, and /srv/b keeps its volume.
        const kept = yield* env.outside.config(id, { current: true });
        const volume = volumeAt(kept, "/srv/b");
        const key = mountKeyAt(kept, "/srv/b");
        const moved = Str.replace("mp=/srv/b", "mp=/srv/c")(mountAt(kept, "/srv/b") ?? "");
        yield* env.outside.update(id, { [key]: moved }, [], [], undefined);
        yield* stack.deploy(guest);
        const afterMove = yield* env.outside.pending(id);
        expect(afterMove).toEqual([]);
        yield* env.outside.update(id, {}, [key], [], undefined);
        yield* stack.deploy(guest);
        const afterDetach = yield* env.outside.pending(id);
        expect(afterDetach).toEqual([]);
        yield* env.outside.reboot(id);
        const restarted = yield* env.outside.config(id, { current: true });
        expect(volumeAt(restarted, "/srv/b")).toBe(volume);
        const again = yield* stack.plan(guest);
        expect(actions(again)).toEqual({ guest: "noop", "guest-restart": "noop" });
        yield* stack.destroy();
        const gone = yield* exists(env, vmid);
        expect(gone).toBe(false);
      }),
    { timeout },
  );
  provider(
    "pendingMounts",
    "a running guest's mount points keep their volumes whatever pending changes move, and a deploy that takes one back applies the rest at once",
    (stack) =>
      Effect.gen(function* () {
        const env = yield* environment;
        const vmid = vmids.pendingMounts;
        const id = { node: env.node, vmid };
        const a = { path: "/srv/a", storage: "local-lvm", size: 1 };
        const b = { path: "/srv/b", storage: "local-lvm", size: 1 };
        const guest = (mountPoints: ReadonlyArray<Proxmox.MountPoint>) =>
          Proxmox.Lxc("guest", props(env, vmid, { mountPoints })).pipe(RemovalPolicy.destroy());
        yield* stack.destroy();
        yield* stack.deploy(guest([a, b]));
        const first = yield* env.outside.config(id, { current: true });
        const volumeA = volumeAt(first, "/srv/a");
        const volumeB = volumeAt(first, "/srv/b");
        const keyA = mountKeyAt(first, "/srv/a");
        const keyB = mountKeyAt(first, "/srv/b");

        // Someone moves /srv/a's volume onto /srv/b, pending: the deploy takes it back and keeps /srv/b's.
        const onto = Str.replace("mp=/srv/a", "mp=/srv/b")(mountAt(first, "/srv/a") ?? "");
        yield* env.outside.update(id, { [keyA]: onto }, [], [], undefined);
        yield* stack.deploy(guest([a, b]));
        const afterOnto = yield* env.outside.pending(id);
        expect(afterOnto).toEqual([]);
        yield* env.outside.reboot(id);
        const restarted = yield* env.outside.config(id, { current: true });
        expect([volumeAt(restarted, "/srv/a"), volumeAt(restarted, "/srv/b")]).toEqual([
          volumeA,
          volumeB,
        ]);

        // Someone moves /srv/b's volume away, pending, while the props grow it and back it up: one deploy does all,
        // leaving nothing pending.
        const away = Str.replace("mp=/srv/b", "mp=/srv/c")(mountAt(restarted, "/srv/b") ?? "");
        yield* env.outside.update(id, { [keyB]: away }, [], [], undefined);
        const grown = [a, { ...b, size: 2, backup: true }];
        yield* stack.deploy(guest(grown));
        const settled = yield* stack.plan(guest(grown));
        expect(actions(settled)).toEqual({ guest: "noop", "guest-restart": "noop" });
        const afterGrowth = yield* env.outside.pending(id);
        expect(afterGrowth).toEqual([]);
        const last = yield* env.outside.config(id, { current: true });
        const grownB = (config: typeof last) => {
          expect(volumeAt(config, "/srv/b")).toBe(volumeB);
          expect(mountAt(config, "/srv/b")).toContain("size=2G");
          expect(mountAt(config, "/srv/b")).toContain("backup=1");
        };
        grownB(last);

        // Someone mounts /srv/a read-only, pending: an option the props do not describe, which the deploy keeps.
        // One restart applies it, and /srv/b is still the grown volume.
        yield* env.outside.update(
          id,
          { [keyA]: `${mountAt(last, "/srv/a") ?? ""},ro=1` },
          [],
          [],
          undefined,
        );
        yield* stack.deploy(guest(grown));
        const readOnly = yield* env.outside.pending(id);
        expect(Arr.map(readOnly, (item) => item.key)).toEqual([keyA]);
        yield* env.outside.reboot(id);
        const applied = yield* env.outside.config(id, { current: true });
        expect(mountAt(applied, "/srv/a")).toContain("ro=1");
        grownB(applied);
        const unchanged = yield* stack.plan(guest(grown));
        expect(actions(unchanged)).toEqual({ guest: "noop", "guest-restart": "noop" });
        yield* stack.destroy();
        const gone = yield* exists(env, vmid);
        expect(gone).toBe(false);
      }),
    { timeout },
  );

  // Register independent scenarios concurrently (bounded by `semaphore`) before exclusive ACL/token scenarios.
  if (options !== undefined) {
    const batches = Math.max(1, Math.ceil(concurrent.length / limit));
    for (const [name, fn, opts] of concurrent) {
      const testTimeout = typeof opts === "number" ? opts : opts?.timeout;
      // Outer Bun timeout accounts for semaphore queuing; per-scenario execution still enforces `testTimeout`.
      const bunOpts =
        testTimeout === undefined || batches === 1
          ? opts
          : typeof opts === "number"
            ? testTimeout * batches
            : { ...opts, timeout: testTimeout * batches };
      bun.test.concurrent(
        name,
        () => {
          const scratch = Core.scratchStack(options, name);
          const body = fn(scratch);
          const bounded =
            testTimeout === undefined || testTimeout <= deadlineMarginMs * 2
              ? body
              : body.pipe(Effect.timeout(Duration.millis(testTimeout - deadlineMarginMs)));
          return Core.run(
            Core.withProviders(semaphore.withPermit(bounded), options, scratch.name),
            { ...options, state: scratch.state },
          );
        },
        bunOpts,
      );
    }
  }
  for (const [name, fn, opts] of exclusive) {
    test.provider(name, (stack) => semaphore.withPermits(limit)(fn(stack)), opts);
  }
};
