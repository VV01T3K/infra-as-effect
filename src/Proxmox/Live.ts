// The live node: the Proxmox VE API through @distilled.cloud/proxmox, with the `Credentials` and HTTP client the
// stack provides (and, for a node whose certificate a private CA signed, `FetchHttpClient.RequestInit`).
import * as Proxmox from "@distilled.cloud/proxmox";
import * as Access from "@distilled.cloud/proxmox/access";
import * as Lxc from "@distilled.cloud/proxmox/nodes_lxc";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { ProxmoxForbidden, ProxmoxRequestFailed } from "./Errors.ts";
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

export const LiveNode: Layer.Layer<
  ProxmoxNode,
  never,
  Proxmox.Credentials | HttpClient.HttpClient
> = Layer.effect(
  ProxmoxNode,
  Effect.gen(function* () {
    const context = yield* Effect.context<Proxmox.Credentials | HttpClient.HttpClient>();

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
      call(
        node,
        operation,
        start.pipe(
          Effect.flatMap((upid) => Proxmox.waitForTask(node, upid, { timeout: taskTimeout })),
        ),
      ).pipe(Effect.asVoid);

    return ProxmoxNode.of({
      privileges: (node, path) =>
        call(
          node,
          `reading the token's privileges on ${path}`,
          Access.getAccessPermissions({ path }),
        ).pipe(
          Effect.map((byPath) => {
            const privileges = byPath[path];
            return new Set(
              Predicate.isObject(privileges)
                ? Arr.filterMap(Record.toEntries(privileges), ([name, granted]) =>
                    granted === 1 || granted === true ? Result.succeed(name) : Result.failVoid,
                  )
                : [],
            );
          }),
        ),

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
        task(
          guest.node,
          describe("creating", guest),
          Lxc.postNodesByNodeLxc({ ...wire(config), ...guest, ostemplate: template, start: false }),
        ),

      update: (guest, set, remove, revert) =>
        call(
          guest.node,
          describe("changing the configuration", guest),
          Lxc.putNodesByNodeLxcByVmidConfig({
            ...wire(set),
            ...guest,
            ...(remove.length === 0 ? {} : { delete: Arr.join(remove, ",") }),
            ...(revert.length === 0 ? {} : { revert: Arr.join(revert, ",") }),
          }),
        ).pipe(Effect.asVoid),

      resize: (guest, disk, size) =>
        task(
          guest.node,
          describe(`resizing ${disk}`, guest),
          Lxc.putNodesByNodeLxcByVmidResize({ ...guest, disk, size }),
        ),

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
            Effect.flatMap((upid) =>
              Proxmox.waitForTask(guest.node, upid, { timeout: taskTimeout }),
            ),
            Effect.asVoid,
            // Already gone: deleting is idempotent.
            Effect.catchTag("GuestNotFound", () => Effect.void),
          ),
        ),
    });
  }),
);
