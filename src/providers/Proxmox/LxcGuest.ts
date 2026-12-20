import { OwnedBySomeoneElse, Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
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
import { ProxmoxRequestFailed, ReplacementRequired } from "./Errors.ts";
import { type Guest, identity, ProxmoxNode, stables } from "./Node.ts";
import { makePrivilegeCheck } from "./Privileges.ts";
import type { Providers } from "./Providers.ts";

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
 * Changes a running guest can take apply at once; the rest wait as pending changes for `LxcRestart`. A change that
 * needs a new guest (vmid, node, root disk storage, a smaller disk, unprivileged) fails the plan unless
 * `allowReplacement` is set.
 *
 * An existing guest is taken over only when adopted, or when it carries this resource's tag (a lost state). Removing
 * the resource keeps the guest (`retain`); `RemovalPolicy.destroy()` deletes it and its disks.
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

const ofKind = (found: ReadonlyArray<Change>, kind: Change["kind"]) =>
  Arr.filter(found, (change) => change.kind === kind);

const replacementRequired = (props: LxcProps, lines: ReadonlyArray<string>) =>
  ReplacementRequired.make({ node: props.node, vmid: props.vmid, changes: lines });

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
        // Only the tag says whose a guest is: another guest can take the vmid of a deleted one.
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
        // Our guest is gone and another took its vmid: the engine's adoption gate decides (read reports it
        // unowned), and deleting the old one first deletes nothing, since delete keeps untagged guests.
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
        // An update never moves the guest: node or vmid differ here only when they were unknown while planning.
        const before = olds === undefined ? undefined : identity(output ?? olds);
        if (before !== undefined && (before.node !== guest.node || before.vmid !== guest.vmid)) {
          return yield* replacementRequired(props, [
            `guest: ${before.node}/${before.vmid} -> ${guest.node}/${guest.vmid}`,
            "not known while planning; plan again",
          ]);
        }
        yield* checkPrivileges(guest.node, "write");
        const tag = yield* ownerTagOf(fqn);

        const observed = yield* pve.config(guest, { current: false });
        // Our guest always carries the tag: one without it took the vmid after the plan. Only a create, after the
        // engine's adoption gate, takes a guest over: the engine admits an adopted delete-first replacement without
        // handing over what it found, so a create can't tell an adopted guest from one that came after the plan. A
        // create that redoes an interrupted removal can: the engine hands over the tagged guest it was removing, with
        // no adoption gate, so a guest at the vmid without the tag is another one.
        const ours = olds !== undefined || output?.ownerTag === tag;
        if (ours && observed !== undefined && !tags(observed).includes(tag)) {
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
        // The guest just made carries the tag; one without it took the vmid since.
        if (observed === undefined && !tags(config).includes(tag)) {
          return yield* new OwnedBySomeoneElse({
            message: `guest ${guest.vmid} on ${guest.node} does not carry this resource's tag right after it was made: another guest took the vmid. Plan again.`,
            resourceType: "Proxmox.Lxc",
            logicalId: fqn,
            physicalName: `${guest.node}/${guest.vmid}`,
          });
        }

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
          const digest = config["digest"];
          yield* pve.update(
            guest,
            set,
            remove,
            revert,
            typeof digest === "string" ? digest : undefined,
          );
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
