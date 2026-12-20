import * as Proxmox from "@distilled.cloud/proxmox";
import * as Access from "@distilled.cloud/proxmox/access";
import * as Lxc from "@distilled.cloud/proxmox/nodes_lxc";
import * as Tasks from "@distilled.cloud/proxmox/nodes_tasks";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Str from "effect/String";
import { quote, SshClient } from "../../lib/Ssh/SshClient.ts";
import { rootOnly, tags } from "./Config.ts";
import { ProxmoxForbidden, ProxmoxRequestFailed } from "./Errors.ts";
import { proxmoxHttpClient } from "./Http.ts";
import { type Guest, type Pending, ProxmoxNode } from "./Node.ts";

/** Keys Proxmox VE takes as numbers; the configuration model carries every value as text. */
const numericKeys: ReadonlySet<string> = new Set([
  "cores",
  "memory",
  "swap",
  "onboot",
  "unprivileged",
]);

const wire = (config: Readonly<Record<string, string | number>>) =>
  Record.map(config, (value, key) => (numericKeys.has(key) ? Number(value) : value));

/** How long a task (create, start, shutdown, delete) may take. */
const taskTimeout = "10 minutes";

/**
 * Polls a Proxmox VE task until it stops: starts at 250 ms and caps at 1.5 s so short tasks return promptly
 * without polling aggressively on long operations.
 */
const waitForTask = (node: string, upid: string) => {
  const timeout = () => new Proxmox.TaskTimeout({ node, upid });
  return Effect.sleep("250 millis").pipe(
    Effect.andThen(
      Tasks.getNodesByNodeTasksByUpidStatus({ node, upid }).pipe(
        Effect.repeat({
          while: (status) => status.status !== "stopped",
          schedule: Schedule.min([
            Schedule.exponential("250 millis", 1.5),
            Schedule.spaced("1500 millis"),
          ]),
        }),
      ),
    ),
    Effect.flatMap((status) =>
      status.exitstatus === "OK" || /^WARNINGS: \d+$/.test(status.exitstatus ?? "")
        ? Effect.void
        : Effect.fail(
            new Proxmox.TaskFailed({
              node,
              upid,
              message: status.exitstatus ?? "Stopped task has no exit status",
            }),
          ),
    ),
    Effect.timeoutOrElse({
      duration: taskTimeout,
      orElse: () => Effect.fail(timeout()),
    }),
  );
};

/** What any call here fails with before it is mapped. */
type CallError =
  | Proxmox.ProxmoxOpError
  | Lxc.GuestNotFound
  | Proxmox.TaskFailed
  | Proxmox.TaskTimeout;

const reasonOf = (error: CallError): string => {
  const raw: unknown = error.message;
  const message = typeof raw === "string" ? Str.trim(raw) : "";
  return message === "" ? error.name : `${error.name}: ${message}`;
};

const describe = (operation: string, guest: Guest) => `${operation} of guest ${guest.vmid}`;

/** Whether `key` names a device: only root@pam may set, delete or revert one. A bind mount's the token may delete. */
const isDevice = (key: string) => /^dev\d+$/.test(key);

/**
 * One call that may take a machine's storage lock (create, configuration change, resize, delete) at a time per Proxmox
 * VE machine, across every stack of this process. Proxmox VE runs them one at a time anyway, under the lock, but a
 * call waiting on the lock gives up after a fixed 10 s: a loaded machine holds it 1–1.5 s per volume, and a few
 * guest creates at once timed out (`Lxc.check.mounts`). Waiting here has no such limit.
 */
const storageTurns = new Map<string, Semaphore.Semaphore>();

const storageTurn = (endpoint: string, node: string) => {
  const key = `${endpoint} ${node}`;
  const found = storageTurns.get(key);
  if (found !== undefined) return found;
  const made = Semaphore.makeUnsafe(1);
  storageTurns.set(key, made);
  return made;
};

/** `pct set` options setting each key. */
const setArgs = (set: Readonly<Record<string, string>>) =>
  Arr.map(Record.toEntries(set), ([key, value]) => `--${key} ${quote(value)}`);

/**
 * The Proxmox VE API with the stack's token; bind mounts and devices, which only root@pam may set, with `pct set`
 * over the machine's root SSH, reached by its node name: the stack's `SshClient`, needed only for those.
 */
export const LiveNode: Layer.Layer<
  ProxmoxNode,
  never,
  Proxmox.Credentials | HttpClient.HttpClient
> = Layer.effect(
  ProxmoxNode,
  Effect.gen(function* () {
    const rawContext = yield* Effect.context<Proxmox.Credentials | HttpClient.HttpClient>();
    const rawHttp = Context.get(rawContext, HttpClient.HttpClient);
    const http = rawHttp.pipe(proxmoxHttpClient());
    const context = Context.add(rawContext, HttpClient.HttpClient, http);
    const sshClient = yield* Effect.serviceOption(SshClient);
    const { endpoint } = yield* yield* Proxmox.Credentials;
    /** Runs `effect` in the machine's turn at its storage (`storageTurns`). */
    const inStorageTurn =
      (node: string) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        storageTurn(endpoint, node).withPermits(1)(effect);

    /**
     * Runs a call with the stack's credentials: a refusal becomes `ProxmoxForbidden`, any other failure
     * `ProxmoxRequestFailed`.
     */
    const call = <A>(
      node: string,
      operation: string,
      effect: Effect.Effect<A, CallError, Proxmox.Credentials | HttpClient.HttpClient>,
    ): Effect.Effect<A, ProxmoxForbidden | ProxmoxRequestFailed> =>
      effect.pipe(
        Effect.catchTag("Forbidden", (error) =>
          Effect.fail(ProxmoxForbidden.make({ node, operation, reason: Str.trim(error.message) })),
        ),
        Effect.mapError((error) =>
          Schema.is(ProxmoxForbidden)(error)
            ? error
            : ProxmoxRequestFailed.make({ node, operation, reason: reasonOf(error) }),
        ),
        Effect.provideContext(context),
      );

    /** Runs a call that starts a task, and waits for the task to finish. */
    const task = (
      node: string,
      operation: string,
      start: Effect.Effect<string, CallError, Proxmox.Credentials | HttpClient.HttpClient>,
    ) =>
      call(node, operation, start.pipe(Effect.flatMap((upid) => waitForTask(node, upid)))).pipe(
        Effect.asVoid,
      );

    /** The token's privileges on `path`, each with whether it reaches the paths below (1) or not (0). */
    const permissions = (node: string, path: string) =>
      call(
        node,
        `reading the token's privileges on ${path}`,
        Access.getAccessPermissions({ path }),
      ).pipe(
        Effect.map((byPath): ReadonlyArray<readonly [string, boolean]> => {
          const held = byPath[path];
          return Predicate.isObject(held)
            ? Arr.filterMap(
                Record.toEntries(held),
                ([name, granted]): Result.Result<readonly [string, boolean], void> =>
                  granted === 0 || granted === false
                    ? Result.succeed([name, false])
                    : granted === 1 || granted === true
                      ? Result.succeed([name, true])
                      : Result.failVoid,
              )
            : [];
        }),
      );

    /** The privileges that reach the paths below `path` too: what the guests under `/vms` get. */
    const privileges = (node: string, path: string) =>
      permissions(node, path).pipe(
        Effect.map(
          (held): ReadonlySet<string> =>
            new Set(
              Arr.filterMap(held, ([name, inherited]) =>
                inherited ? Result.succeed(name) : Result.failVoid,
              ),
            ),
        ),
      );

    /** The machine's root SSH, for what only root@pam may change: refused before any change when the stack has none. */
    const machineSsh = (guest: Guest, operation: string) =>
      Effect.fromOption(sshClient).pipe(
        Effect.mapError(() =>
          ProxmoxRequestFailed.make({
            node: guest.node,
            operation,
            reason:
              "bind mounts and devices are set as root over the machine's SSH, and the stack provides no SshClient",
          }),
        ),
      );

    /**
     * `pct set` as root on the guest's machine, for what only root@pam may change. Only for a token that may change
     * the guest's disks (`VM.Config.Disk` on the guest itself, as Proxmox VE asks of a mount point), and only while
     * the guest has the configuration `digest` names, the one the changes were worked out from: a concurrent change
     * fails it instead.
     */
    const asRoot = Effect.fnUntraced(function* (
      guest: Guest,
      operation: string,
      args: ReadonlyArray<string>,
      digest: string,
    ) {
      const ssh = yield* machineSsh(guest, operation);
      const path = `/vms/${guest.vmid}`;
      const held = yield* permissions(guest.node, path);
      if (!Arr.some(held, ([name]) => name === "VM.Config.Disk")) {
        return yield* ProxmoxForbidden.make({
          node: guest.node,
          operation,
          reason: `the token lacks VM.Config.Disk on ${path}`,
        });
      }
      return yield* ssh
        .run(guest.node, `pct set ${guest.vmid} --digest ${quote(digest)} ${Arr.join(args, " ")}`)
        .pipe(
          Effect.mapError((error) =>
            ProxmoxRequestFailed.make({ node: guest.node, operation, reason: error.message }),
          ),
          Effect.asVoid,
        );
    });

    /**
     * The digest of the guest's configuration as the token reads it now, from the same read that shows the guest
     * still carries `tag`: the one this stack made, not another made at its vmid since.
     */
    const digestOf = Effect.fnUntraced(function* (guest: Guest, operation: string, tag: string) {
      const config = yield* call(
        guest.node,
        operation,
        Lxc.getNodesByNodeLxcByVmidConfig({ ...guest, current: false }),
      );
      if (!tags({ ...config }).includes(tag)) {
        return yield* ProxmoxRequestFailed.make({
          node: guest.node,
          operation,
          reason: `the guest no longer carries the tag ${tag} it was made with`,
        });
      }
      const digest = Predicate.hasProperty(config, "digest") ? config.digest : undefined;
      if (typeof digest === "string") return digest;
      return yield* ProxmoxRequestFailed.make({
        node: guest.node,
        operation,
        reason: "the configuration came without its digest",
      });
    });

    return ProxmoxNode.of({
      privileges,

      config: (guest, options) =>
        call(
          guest.node,
          describe("reading the configuration", guest),
          Lxc.getNodesByNodeLxcByVmidConfig({ ...guest, current: options.current }).pipe(
            Effect.map((config) => ({ ...config })),
            Effect.catchTag("GuestNotFound", () => Effect.undefined),
          ),
        ),

      pending: (guest) =>
        call(
          guest.node,
          describe("reading the pending changes", guest),
          Lxc.getNodesByNodeLxcByVmidPending(guest),
        ).pipe(
          Effect.map(
            Arr.filterMap((item): Result.Result<Pending, void> => {
              const deleted = item.delete !== undefined && item.delete !== 0;
              if (!deleted && item.pending === undefined) return Result.failVoid;
              return Result.succeed({
                key: item.key,
                value: item.value,
                pending: deleted ? undefined : item.pending,
              });
            }),
          ),
        ),

      status: (guest) =>
        call(
          guest.node,
          describe("reading the status", guest),
          Lxc.getNodesByNodeLxcByVmidStatusCurrent(guest),
        ).pipe(
          Effect.map((status) => ({
            running: status.status === "running",
            pid:
              Predicate.hasProperty(status, "pid") && typeof status.pid === "number"
                ? status.pid
                : undefined,
            uptime: status.uptime ?? 0,
          })),
        ),

      create: (guest, template, config) =>
        Effect.gen(function* () {
          const api = Record.filter(config, (value, key) => !rootOnly({ key, value: `${value}` }));
          const root = Record.filter(config, (value, key) => rootOnly({ key, value: `${value}` }));
          const create = task(
            guest.node,
            describe("creating", guest),
            Lxc.postNodesByNodeLxc({ ...wire(api), ...guest, ostemplate: template, start: false }),
          );
          if (Record.isEmptyRecord(root)) return yield* create;
          // Checked before anything is made: a guest with only part of its configuration would be left behind.
          const operation = describe("setting bind mounts and devices", guest);
          yield* machineSsh(guest, operation);
          const owner = config["tags"];
          const tag = yield* Effect.fromNullishOr(
            typeof owner === "string" ? owner : undefined,
          ).pipe(
            Effect.mapError(() =>
              ProxmoxRequestFailed.make({
                node: guest.node,
                operation,
                reason: "a new guest with bind mounts or devices needs its owner tag",
              }),
            ),
          );
          yield* create;
          // The guest this call just made, and no other since.
          const digest = yield* digestOf(guest, operation, tag);
          return yield* asRoot(
            guest,
            operation,
            setArgs(Record.map(root, (value) => `${value}`)),
            digest,
          );
        }).pipe(inStorageTurn(guest.node)),

      update: (guest, set, remove, revert, digest) =>
        Effect.gen(function* () {
          const operation = describe("changing the configuration", guest);
          const apiSet = Record.filter(set, (value, key) => !rootOnly({ key, value }));
          const rootSet = Record.filter(set, (value, key) => rootOnly({ key, value }));
          const apiRemove = Arr.filter(remove, (key) => !isDevice(key));
          const rootRemove = Arr.filter(remove, isDevice);
          const apiRevert = Arr.filter(revert, (key) => !isDevice(key));
          const rootRevert = Arr.filter(revert, isDevice);
          const rootArgs = [
            ...setArgs(rootSet),
            ...(rootRemove.length === 0 ? [] : [`--delete ${quote(Arr.join(rootRemove, ","))}`]),
            ...(rootRevert.length === 0 ? [] : [`--revert ${quote(Arr.join(rootRevert, ","))}`]),
          ];
          // Root's first, while the guest still has the configuration the changes come from.
          if (rootArgs.length > 0) {
            const known = yield* Effect.fromNullishOr(digest).pipe(
              Effect.mapError(() =>
                ProxmoxRequestFailed.make({
                  node: guest.node,
                  operation,
                  reason: "no digest of the configuration the changes come from",
                }),
              ),
            );
            yield* asRoot(guest, operation, rootArgs, known);
          }
          if (!Record.isEmptyRecord(apiSet) || apiRemove.length > 0 || apiRevert.length > 0) {
            yield* call(
              guest.node,
              operation,
              Lxc.putNodesByNodeLxcByVmidConfig({
                ...wire(apiSet),
                ...guest,
                ...(apiRemove.length === 0 ? {} : { delete: Arr.join(apiRemove, ",") }),
                ...(apiRevert.length === 0 ? {} : { revert: Arr.join(apiRevert, ",") }),
              }),
            );
          }
        }).pipe(inStorageTurn(guest.node)),

      resize: (guest, disk, size) =>
        task(
          guest.node,
          describe(`resizing ${disk}`, guest),
          Lxc.putNodesByNodeLxcByVmidResize({ ...guest, disk, size }),
        ).pipe(inStorageTurn(guest.node)),

      start: (guest) =>
        task(
          guest.node,
          describe("starting", guest),
          Lxc.postNodesByNodeLxcByVmidStatusStart(guest),
        ),

      reboot: (guest) =>
        task(
          guest.node,
          describe("restarting", guest),
          Lxc.postNodesByNodeLxcByVmidStatusReboot(guest),
        ),

      stop: (guest) =>
        task(
          guest.node,
          describe("shutting down", guest),
          Lxc.postNodesByNodeLxcByVmidStatusShutdown({ ...guest, forceStop: true, timeout: 60 }),
        ),

      address: (_guest, configured) => Effect.succeed(configured),

      // Only the guest and the disks its configuration lists: no purge of jobs that name it, no sweep of other
      // disks that carry its vmid.
      destroy: (guest) =>
        call(
          guest.node,
          describe("deleting", guest),
          Lxc.deleteNodesByNodeLxcByVmid(guest).pipe(
            Effect.flatMap((upid) => waitForTask(guest.node, upid)),
            Effect.asVoid,
            // Already gone: deleting is idempotent.
            Effect.catchTag("GuestNotFound", () => Effect.void),
          ),
        ).pipe(inStorageTurn(guest.node)),
    });
  }),
);
