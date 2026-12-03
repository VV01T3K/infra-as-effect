/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// The Proxmox.Lxc tests, shared by the check stage (live: Proxmox VE's API) and the dev stage (local: dev-guest
// containers). Each stage file supplies an Environment: where guests go, and how a test sees them without the
// provider.
import { expect } from "bun:test";
import type * as Test from "@alchemy.run/test/Bun";
import { adopt, OwnedBySomeoneElse } from "alchemy/AdoptPolicy";
import { DestroyError } from "alchemy/Apply";
import * as Plan from "alchemy/Plan";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as State from "alchemy/State";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Record from "effect/Record";
import { createConfig } from "../../src/Proxmox/Config.ts";
import * as Proxmox from "../../src/Proxmox/index.ts";
import type { ProxmoxNode } from "../../src/Proxmox/Node.ts";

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
  /** From now on the token has no privileges at all. */
  readonly denyAll: Effect.Effect<void, unknown>;
  /** From now on the token has every privilege again. */
  readonly allowAll: Effect.Effect<void, unknown>;
}

type Harness = ReturnType<typeof Test.make>;

/** Every planned action, by logical id; deletions included. */
export const actions = (plan: Plan.Plan) =>
  Record.fromEntries(
    Arr.map(Plan.describePlan(plan).resources, (row) => [row.logicalId, row.action] as const),
  );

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

export const scenarios = ({
  test,
  environment,
  vmids,
  timeout,
}: {
  readonly test: Harness["test"];
  readonly environment: Effect.Effect<Environment, unknown>;
  /** One vmid per test, so a failed test's guest never meets another test. */
  readonly vmids: {
    readonly lifecycle: number;
    readonly live: number;
    readonly adopt: number;
    readonly forbidden: number;
    readonly replace: number;
    readonly retain: number;
    readonly privileges: number;
  };
  readonly timeout: number;
}) => {
  test.provider(
    "creates and starts a guest, plans nothing the second time, and destroys it",
    (stack) =>
      Effect.gen(function* () {
        const env = yield* environment;
        const vmid = vmids.lifecycle;
        const guest = Proxmox.Lxc("guest", props(env, vmid)).pipe(RemovalPolicy.destroy());
        yield* stack.destroy();

        const first = yield* stack.plan(guest);
        expect(actions(first)).toEqual({ guest: "create", "guest-restart": "create" });
        const output = yield* stack.deploy(guest);
        expect(output).toEqual({
          node: env.node,
          vmid,
          hostname: `guest-${vmid}`,
          address: env.address(vmid),
        });
        const created = yield* observed(env, vmid);
        expect(created.running).toBe(true);
        expect(created.memory).toBe(256);
        expect(created.hostname).toBe(`guest-${vmid}`);

        const again = yield* stack.plan(guest);
        expect(actions(again)).toEqual({ guest: "noop", "guest-restart": "noop" });

        // Someone else's guest took the vmid since: the stack neither changes nor deletes it.
        yield* destroyOutside(env, vmid);
        yield* createOutside(env, vmid);
        const theirs = yield* observed(env, vmid);
        const refused: unknown = yield* Effect.flip(stack.deploy(guest));
        expect(refused).toBeInstanceOf(OwnedBySomeoneElse);
        yield* stack.destroy();
        const kept = yield* observed(env, vmid);
        expect(kept).toEqual(theirs);
        yield* destroyOutside(env, vmid);
      }),
    { timeout },
  );

  test.provider(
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

  test.provider(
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

  test.provider(
    "a guest the token may not read fails the plan loudly; nothing is created, replaced or deleted",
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
        yield* stack.destroy();
        const gone = yield* exists(env, vmid);
        expect(gone).toBe(false);
      }).pipe(
        Effect.ensuring(Effect.orDie(environment.pipe(Effect.flatMap((env) => env.allowAll)))),
      ),
    { timeout },
  );

  test.provider(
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

  test.provider(
    "removing a guest from the stack keeps it",
    (stack) =>
      Effect.gen(function* () {
        const env = yield* environment;
        const vmid = vmids.retain;
        yield* stack.destroy();
        yield* stack.deploy(Proxmox.Lxc("guest", props(env, vmid)));
        const before = yield* observed(env, vmid);
        const removal = yield* stack.plan(Effect.void);
        expect(actions(removal)).toEqual({ guest: "orphaned", "guest-restart": "delete" });
        yield* stack.deploy(Effect.void).pipe(Effect.asVoid);
        const after = yield* observed(env, vmid);
        expect(after.pid).toBe(before.pid);
        yield* destroyOutside(env, vmid);
      }),
    { timeout },
  );

  test.provider(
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
};
