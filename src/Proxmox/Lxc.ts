// Proxmox.Lxc: a container guest on a Proxmox VE node (docs/plan.md, "Phase 1 design"). Two resources make one
// guest: `LxcGuest` creates the guest and keeps its configuration, applying at once what a running guest can take;
// `LxcRestart` restarts it when a change waits for a restart, so a restart is always its own step in the plan.
import { OwnedBySomeoneElse, Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import type { InputProps } from "alchemy/Input";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import {
  addressOf,
  type Change,
  changes,
  createConfig,
  describe,
  type LxcProps,
  type Observed,
  ownerTag,
  tags,
  validate,
} from "./Config.ts";
import {
  InsufficientPrivileges,
  ProxmoxRequestFailed,
  ReplacementRequired,
  RestartIncomplete,
} from "./Errors.ts";
import { type Guest, ProxmoxNode } from "./Node.ts";
import type { Providers } from "./Providers.ts";

export type { LxcProps, MountPoint, Network } from "./Config.ts";

export interface LxcAttributes {
  node: string;
  vmid: number;
  hostname: string;
  /** The guest's IPv4 address without its prefix length; `undefined` with DHCP. */
  address: string | undefined;
  /**
   * The tag this resource put on the guest (`iae-…`); `undefined` for a guest it has not taken over yet. A guest at
   * the vmid without it is another guest, which only adoption takes over.
   */
  ownerTag: string | undefined;
}

/**
 * A container guest's configuration. Use {@link Lxc}, which declares it with its {@link LxcRestart}.
 *
 * Each deploy reads the guest from its node and changes what differs. A running guest takes hostname, cores,
 * memory, swap, network, a new mount point, a mount point's backup flag and a bigger disk at once, without a
 * restart. Features, nameservers, the console mode and removing a mount point wait as pending changes, which the
 * guest's `LxcRestart` applies with a restart. A mount point is its path: a new path is a new volume. A change that needs a new guest (vmid, node, root disk storage, a smaller disk, unprivileged) fails
 * the plan unless `allowReplacement` is set. The template only seeds a new guest.
 *
 * A guest that exists before its first deploy is taken over only with `adopt(true)` or `--adopt`, unless it carries
 * this resource's tag (a state that was lost): then it is this resource's guest again, never a second one. The same
 * holds for a guest that took the vmid after this resource's guest was deleted: the plan shows a replacement, which
 * deletes nothing of that guest and takes it over only when adopted.
 *
 * Removing the resource keeps the guest (removal policy `retain`); `RemovalPolicy.destroy()` deletes it and its
 * disks.
 */
export interface LxcGuest extends Resource<
  "Proxmox.Lxc",
  LxcProps,
  LxcAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const LxcGuest = Resource<LxcGuest>("Proxmox.Lxc", { defaultRemovalPolicy: "retain" });

export interface LxcRestartAttributes {
  node: string;
  vmid: number;
}

export interface LxcRestartProps extends LxcProps {
  /**
   * The guest itself. A reference to the whole resource stays a dependency while the guest updates (a reference to
   * one of its stable outputs, `node` or `vmid`, resolves to a plain value when planned), so the restart always
   * runs after the guest's own changes.
   */
  readonly guest: LxcAttributes;
}

/**
 * Restarts a running guest whose configuration has changes that wait for a restart. Its props are the guest's: it
 * plans an update exactly when the running guest differs from them in a way only a restart applies. Creating it
 * restarts the guest only when it waits for such a change: an adopted guest, or one whose state was lost. Removing it
 * restarts nothing.
 */
export interface LxcRestart extends Resource<
  "Proxmox.LxcRestart",
  LxcRestartProps,
  LxcRestartAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const LxcRestart = Resource<LxcRestart>("Proxmox.LxcRestart");

/**
 * A container guest: its configuration (`id`) and the restart step its changes may need (`<id>-restart`).
 *
 * @example
 * ```typescript
 * const zoltan = yield* Proxmox.Lxc("zoltan", {
 *   node: "kestrel",
 *   vmid: 2010,
 *   hostname: "zoltan",
 *   template: "local:vztmpl/alpine-3.24-default_20261105_amd64.tar.xz",
 *   cores: 4,
 *   memory: 8192,
 *   disk: 100,
 *   network: { bridge: "vmbr0", vlan: 20, address: "10.20.0.10/24", gateway: "10.20.0.1" },
 *   features: { nesting: true },
 * });
 * ```
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const Lxc = (id: string, props: InputProps<LxcProps>) =>
  Effect.gen(function* () {
    const guest = yield* LxcGuest(id, props);
    yield* LxcRestart(`${id}-restart`, { ...props, guest });
    return guest;
  });

const stables = ["node", "vmid"] as const;

const identity = (props: Pick<LxcProps, "node" | "vmid">): Guest => ({
  node: props.node,
  vmid: props.vmid,
});

/** Privileges every plan needs, and those every change needs, by path. */
const required = {
  read: [["/vms", "VM.Audit"]],
  write: [
    ["/vms", "VM.Allocate"],
    ["/vms", "VM.Audit"],
    ["/vms", "VM.Config.CPU"],
    ["/vms", "VM.Config.Disk"],
    ["/vms", "VM.Config.Memory"],
    ["/vms", "VM.Config.Network"],
    ["/vms", "VM.Config.Options"],
    ["/vms", "VM.PowerMgmt"],
    ["/storage", "Datastore.AllocateSpace"],
    ["/storage", "Datastore.Audit"],
    ["/sdn/zones/localnetwork", "SDN.Use"],
  ],
} as const;

/**
 * Checks the token's privileges once per node and kind: before the first read (`read`), and before the first
 * change (`write`). A privilege set on a deeper path can still take one away for one guest; that guest's calls fail
 * with `ProxmoxForbidden`.
 */
const makePrivilegeCheck = (pve: ProxmoxNode["Service"]) => {
  const passed = new Set<string>();
  return (node: string, kind: keyof typeof required) =>
    Effect.suspend(() => {
      const key = `${kind} ${node}`;
      if (passed.has(key)) return Effect.void;
      return Effect.gen(function* () {
        const paths = Arr.dedupe(Arr.map(required[kind], ([path]) => path));
        const held = yield* Effect.forEach(
          paths,
          (path) =>
            pve
              .privileges(node, path)
              .pipe(Effect.map((privileges) => [path, privileges] as const)),
          { concurrency: "unbounded" },
        );
        const missing = Arr.filter(required[kind], ([path, privilege]) =>
          Arr.some(
            held,
            ([heldPath, privileges]) => heldPath === path && !privileges.has(privilege),
          ),
        );
        if (missing.length > 0) {
          return yield* InsufficientPrivileges.make({
            missing: Arr.map(missing, ([path, privilege]) => `${path} ${privilege}`),
          });
        }
        return passed.add(key);
      });
    });
};

const ownerTagOf = Effect.fnUntraced(function* (fqn: string) {
  const stack = yield* Stack;
  const stage = yield* Stage;
  return ownerTag({ stack: stack.name, stage, fqn });
});

const attributesOf = Effect.fnUntraced(function* (
  pve: ProxmoxNode["Service"],
  props: LxcProps,
  tag: string,
) {
  const attributes: LxcAttributes = {
    node: props.node,
    vmid: props.vmid,
    hostname: props.hostname,
    address: yield* pve.address(identity(props), addressOf(props.network)),
    ownerTag: tag,
  };
  return attributes;
});

/** Tags that mark a guest as some stack's (`iae-` and a hash). */
const isOwnerTag = (tag: string) => /^iae-[0-9a-f]{16}$/.test(tag);

/** The attributes a guest's configuration describes, for a guest this stack has not configured (yet). */
const observedAttributes = Effect.fnUntraced(function* (
  pve: ProxmoxNode["Service"],
  guest: Guest,
  config: Observed,
  tag: string | undefined,
) {
  const net = typeof config["net0"] === "string" ? config["net0"] : "";
  const ip = /(?:^|,)ip=([^,/]+)/.exec(net)?.[1];
  const attributes: LxcAttributes = {
    ...guest,
    hostname: typeof config["hostname"] === "string" ? config["hostname"] : "",
    address: yield* pve.address(guest, ip === undefined || ip === "dhcp" ? undefined : ip),
    ownerTag: tag,
  };
  return attributes;
});

const replacementRequired = (props: LxcProps, lines: ReadonlyArray<string>) =>
  ReplacementRequired.make({ node: props.node, vmid: props.vmid, changes: lines });

const ofKind = (found: ReadonlyArray<Change>, kind: Change["kind"]) =>
  Arr.filter(found, (change) => change.kind === kind);

export const LxcGuestProvider = Provider.effect(
  LxcGuest,
  Effect.gen(function* () {
    const pve = yield* ProxmoxNode;
    const checkPrivileges = makePrivilegeCheck(pve);

    return LxcGuest.Provider.of({
      list: () => Effect.succeed([]),
      stables: [...stables],

      read: Effect.fn(function* ({ fqn, olds, output }) {
        const guest = identity(output ?? olds);
        yield* checkPrivileges(guest.node, "read");
        // A refused read fails here: a guest the token may not see is never taken for a missing one.
        const config = yield* pve.config(guest, { current: false });
        if (config === undefined) return undefined;
        // Only the tag says whose a guest is. Not its vmid: another guest can take the vmid of a deleted one, also
        // the vmid of a replacement's previous generation.
        const tag = yield* ownerTagOf(fqn);
        const tagged = tags(config).includes(tag);
        const attributes = yield* observedAttributes(pve, guest, config, tagged ? tag : undefined);
        return output !== undefined || tagged ? attributes : Unowned(attributes);
      }),

      diff: Effect.fn(function* ({ fqn, olds, news, output }) {
        if (!isResolved(news)) return undefined;
        const props = yield* validate(news);
        const guest = identity(output ?? olds);
        if (guest.node !== props.node || guest.vmid !== props.vmid) {
          if (props.allowReplacement !== true) {
            return yield* replacementRequired(props, [
              `guest: ${guest.node}/${guest.vmid} -> ${props.node}/${props.vmid}`,
            ]);
          }
          // A vmid is unique in the cluster: a guest that only moves node has to go before its replacement.
          return guest.vmid === props.vmid
            ? ({ action: "replace", deleteFirst: true } as const)
            : ({ action: "replace" } as const);
        }
        yield* checkPrivileges(guest.node, "read");
        const config = yield* pve.config(guest, { current: false });
        // Gone since the last deploy: the reconcile creates it again.
        if (config === undefined) return { action: "update", stables: [...stables] } as const;
        const tag = yield* ownerTagOf(fqn);
        const owned = tags(config).includes(tag);
        // The guest this resource tagged is gone and another took its vmid: a new guest for the resource, which the
        // engine's adoption gate admits (read reports it unowned) before anything changes. Deleting the old one
        // first deletes nothing: its delete keeps a guest without the tag.
        if (!owned && output?.ownerTag === tag)
          return { action: "replace", deleteFirst: true } as const;
        const running = yield* pve.config(guest, { current: true });
        const found = changes({ props, observed: config, running });
        const replace = ofKind(found, "replace");
        if (replace.length > 0) {
          if (props.allowReplacement !== true) {
            return yield* replacementRequired(props, Arr.map(replace, describe));
          }
          // Same vmid: the old guest has to go before the new one can take it.
          return { action: "replace", deleteFirst: true } as const;
        }
        const status = yield* pve.status(guest);
        // Docker may give a local guest another address when it restarts.
        const address = yield* pve.address(guest, addressOf(props.network));
        if (
          found.length > 0 ||
          !owned ||
          status.running !== (props.started ?? true) ||
          address !== output?.address
        ) {
          return { action: "update", stables: [...stables] } as const;
        }
        return { action: "noop" } as const;
      }),

      reconcile: Effect.fn(function* ({ fqn, news, olds, output, session }) {
        const props = yield* validate(news);
        const guest = identity(props);
        // An update never moves the guest. Its node or vmid can differ here only when it was unknown while planning
        // (an output of another resource), so the plan could not offer the replacement.
        const before = olds === undefined ? undefined : identity(output ?? olds);
        if (before !== undefined && (before.node !== guest.node || before.vmid !== guest.vmid)) {
          return yield* replacementRequired(props, [
            `guest: ${before.node}/${before.vmid} -> ${guest.node}/${guest.vmid}`,
            "not known while planning; plan again",
          ]);
        }
        yield* checkPrivileges(guest.node, "write");
        const tag = yield* ownerTagOf(fqn);

        // Observe; create when missing.
        const observed = yield* pve.config(guest, { current: false });
        // An update of a guest this resource made or adopted, which always carries its tag: a guest without it took
        // the vmid after the plan. Only a create (after the engine's adoption gate) takes a guest over; the next plan
        // offers it.
        if (olds !== undefined && observed !== undefined && !tags(observed).includes(tag)) {
          return yield* new OwnedBySomeoneElse({
            message: `guest ${guest.vmid} on ${guest.node} does not carry this resource's tag: another guest took the vmid after the plan. Plan again.`,
            resourceType: "Proxmox.Lxc",
            logicalId: fqn,
            physicalName: `${guest.node}/${guest.vmid}`,
          });
        }
        if (observed === undefined) {
          yield* session.note(`creating guest ${guest.vmid} on ${guest.node}`);
          yield* pve.create(guest, props.template, { ...createConfig(props), tags: tag });
        }
        const config = observed ?? (yield* pve.config(guest, { current: false }));
        if (config === undefined) {
          return yield* ProxmoxRequestFailed.make({
            node: guest.node,
            operation: `creating guest ${guest.vmid}`,
            reason: "the guest does not exist after it was created",
          });
        }

        // Sync what differs. A running guest keeps what it cannot take at once as pending, for LxcRestart.
        const running = yield* pve.config(guest, { current: true });
        const found = changes({ props, observed: config, running });
        const replace = ofKind(found, "replace");
        if (replace.length > 0) {
          // Reached only when the old guest is still there: a replacement whose removal policy retains it.
          return yield* replacementRequired(props, [
            ...Arr.map(replace, describe),
            "the guest that has this vmid is still there: a replacement needs RemovalPolicy.destroy() to delete it",
          ]);
        }
        const set: Record<string, string> = {};
        const remove: Array<string> = [];
        const revert: Array<string> = [];
        const syncing = [...ofKind(found, "live"), ...ofKind(found, "restart")];
        // A pending change back to the running value is dropped: Proxmox VE ignores deleting a key the running guest
        // does not have, so a pending value of such a key would stay forever.
        const waiting = syncing.length === 0 ? [] : yield* pve.pending(guest);
        for (const change of syncing) {
          const queued = Arr.findFirst(waiting, (item) => item.key === change.key);
          if (Option.isSome(queued) && queued.value.value === change.to) revert.push(change.key);
          else if (change.to === undefined) remove.push(change.key);
          else set[change.key] = change.to;
        }
        // This stack's tag, and no other stack's: an adopted guest is found again only by its new owner.
        const current = tags(config);
        const kept = Arr.filter(current, (other) => !isOwnerTag(other));
        if (!current.includes(tag) || kept.length + 1 !== current.length) {
          set["tags"] = Arr.join([...kept, tag], ";");
        }
        const changed = [...Record.keys(set), ...remove, ...revert];
        if (changed.length > 0) {
          yield* session.note(`changing ${Arr.join(changed, ", ")} of guest ${guest.vmid}`);
          yield* pve.update(guest, set, remove, revert);
        }
        for (const change of ofKind(found, "resize")) {
          if (change.to !== undefined) yield* pve.resize(guest, change.key, change.to);
        }

        const status = yield* pve.status(guest);
        const started = props.started ?? true;
        if (started && !status.running) yield* pve.start(guest);
        if (!started && status.running) yield* pve.stop(guest);
        return yield* attributesOf(pve, props, tag);
      }),

      delete: Effect.fn(function* ({ fqn, output, session }) {
        const guest = identity(output);
        yield* checkPrivileges(guest.node, "write");
        // Forbidden fails here too: only a guest Proxmox VE says does not exist counts as deleted.
        const config = yield* pve.config(guest, { current: false });
        if (config === undefined) return;
        // A guest without this resource's tag is another one that took the vmid since: this one is gone.
        const tag = yield* ownerTagOf(fqn);
        if (!tags(config).includes(tag)) {
          yield* session.note(`guest ${guest.vmid} on ${guest.node} is not this stack's: kept`);
          return;
        }
        yield* session.note(`deleting guest ${guest.vmid} on ${guest.node} and its disks`);
        const status = yield* pve.status(guest);
        if (status.running) yield* pve.stop(guest);
        yield* pve.destroy(guest);
      }),
    });
  }),
);

export const LxcRestartProvider = Provider.effect(
  LxcRestart,
  Effect.gen(function* () {
    const pve = yield* ProxmoxNode;
    const checkPrivileges = makePrivilegeCheck(pve);

    return LxcRestart.Provider.of({
      list: () => Effect.succeed([]),
      stables: [...stables],

      diff: Effect.fn(function* ({ news }) {
        if (!isResolved(news)) return undefined;
        const props = yield* validate(news);
        const guest = identity(props);
        yield* checkPrivileges(guest.node, "read");
        // As the running container has it, without pending changes.
        const config = yield* pve.config(guest, { current: true });
        if (config === undefined) return { action: "noop" } as const;
        const status = yield* pve.status(guest);
        if (!status.running) return { action: "noop" } as const;
        const waiting = ofKind(changes({ props, observed: config }), "restart");
        return waiting.length > 0
          ? ({ action: "update", stables: [...stables] } as const)
          : ({ action: "noop" } as const);
      }),

      reconcile: Effect.fn(function* ({ news, session }) {
        const props = yield* validate(news);
        const guest = identity(props);
        const attributes: LxcRestartAttributes = { node: guest.node, vmid: guest.vmid };
        // An update, or the step's create: a guest just adopted, or found again after its state was lost, may wait
        // for a restart too. A guest this deploy created waits for none.
        const status = yield* pve.status(guest);
        if (!status.running) return attributes;
        // Only for this resource's config, as the plan showed: a change someone else left pending waits.
        const config = yield* pve.config(guest, { current: true });
        if (config === undefined) return attributes;
        if (ofKind(changes({ props, observed: config }), "restart").length === 0) return attributes;
        const pending = yield* pve.pending(guest);
        yield* checkPrivileges(guest.node, "write");
        yield* session.note(
          `restarting guest ${guest.vmid} to apply ${Arr.join(
            Arr.map(pending, (item) => item.key),
            ", ",
          )}`,
        );
        yield* pve.reboot(guest);
        const left = yield* pve.pending(guest);
        if (left.length > 0) {
          return yield* RestartIncomplete.make({
            node: guest.node,
            vmid: guest.vmid,
            pending: Arr.map(left, (item) => item.key),
          });
        }
        return attributes;
      }),

      // Nothing to delete: the step owns no state of its own.
      delete: () => Effect.void,
    });
  }),
);
