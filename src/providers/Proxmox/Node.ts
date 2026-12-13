import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { Observed } from "./Config.ts";
import type { ProxmoxForbidden, ProxmoxRequestFailed } from "./Errors.ts";

export type NodeError = ProxmoxForbidden | ProxmoxRequestFailed;

export interface GuestStatus {
  readonly running: boolean;
  /** The container's init process on its node, while it runs: a restart gives it a new one. */
  readonly pid: number | undefined;
  /** Seconds since it started. */
  readonly uptime: number;
}

/** A key whose new value waits for the next restart, as Proxmox VE's `pending` call lists it. */
export interface Pending {
  readonly key: string;
  readonly value: string | undefined;
  /** The new value, or `undefined` when the key is to be deleted. */
  readonly pending: string | undefined;
}

export interface Guest {
  readonly node: string;
  readonly vmid: number;
}

/** The calls the Proxmox resources make: the Proxmox VE API (Live.ts) or dev-guest containers (Local.ts). */
export class ProxmoxNode extends Context.Service<
  ProxmoxNode,
  {
    /** The privileges the token has on `path` (`/vms`, `/storage`, ...). */
    readonly privileges: (
      node: string,
      path: string,
    ) => Effect.Effect<ReadonlySet<string>, NodeError>;
    /**
     * The guest's configuration, `undefined` when no guest has this vmid on the node. With `current`, as the running
     * container has it; otherwise with its pending changes applied. Fails with `ProxmoxForbidden` when the token may
     * not read it: that is never "gone".
     */
    readonly config: (
      guest: Guest,
      options: { readonly current: boolean },
    ) => Effect.Effect<Observed | undefined, NodeError>;
    /** The keys whose new value waits for the next restart. */
    readonly pending: (guest: Guest) => Effect.Effect<ReadonlyArray<Pending>, NodeError>;
    readonly status: (guest: Guest) => Effect.Effect<GuestStatus, NodeError>;
    /**
     * The IPv4 address this computer reaches the guest at, given the one its configuration sets: on Proxmox VE that
     * one; locally, the container's address on its Docker network (`undefined` without one), never a lab address.
     */
    readonly address: (
      guest: Guest,
      configured: string | undefined,
    ) => Effect.Effect<string | undefined, NodeError>;
    /** Creates a stopped guest from `template`; returns once it exists. */
    readonly create: (
      guest: Guest,
      template: string,
      config: Readonly<Record<string, string | number>>,
    ) => Effect.Effect<void, NodeError>;
    /**
     * Sets and deletes keys, and drops the pending changes of the keys in `revert`. A running guest applies what it
     * can at once and keeps the rest pending. `digest` is the one of the configuration the changes were worked out
     * from: what only root@pam may change is changed only while the guest still has it.
     */
    readonly update: (
      guest: Guest,
      set: Readonly<Record<string, string>>,
      remove: ReadonlyArray<string>,
      revert: ReadonlyArray<string>,
      digest: string | undefined,
    ) => Effect.Effect<void, NodeError>;
    /** Grows a disk (`rootfs`, `mp0`, ...) to `size` (`4G`). */
    readonly resize: (guest: Guest, disk: string, size: string) => Effect.Effect<void, NodeError>;
    readonly start: (guest: Guest) => Effect.Effect<void, NodeError>;
    /** Shuts the guest down cleanly, then starts it again; applies its pending changes. */
    readonly reboot: (guest: Guest) => Effect.Effect<void, NodeError>;
    readonly stop: (guest: Guest) => Effect.Effect<void, NodeError>;
    /** Deletes a stopped guest and its disks. */
    readonly destroy: (guest: Guest) => Effect.Effect<void, NodeError>;
  }
>()("infra-as-effect/providers/Proxmox/Node/ProxmoxNode") {}

export const stables = ["node", "vmid"] as const;

export const identity = (props: Guest): Guest => ({
  node: props.node,
  vmid: props.vmid,
});
