import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { type Change, changes, type LxcProps, validate } from "./Config.ts";
import { RestartIncomplete } from "./Errors.ts";
import type { LxcAttributes } from "./LxcGuest.ts";
import { identity, ProxmoxNode, stables } from "./Node.ts";
import { makePrivilegeCheck } from "./Privileges.ts";
import type { Providers } from "./Providers.ts";

export interface LxcRestartAttributes {
  node: string;
  vmid: number;
}

export interface LxcRestartProps extends LxcProps {
  /**
   * The guest itself, not its `node` or `vmid`: stable outputs resolve to plain values when planned, so only the
   * whole resource keeps the restart after the guest's own changes.
   */
  readonly guest: LxcAttributes;
}

/**
 * Restarts a running guest when its configuration has changes only a restart applies, as its own plan step. Its
 * props are the guest's. Removing it restarts nothing.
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

const ofKind = (found: ReadonlyArray<Change>, kind: Change["kind"]) =>
  Arr.filter(found, (change) => change.kind === kind);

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
        // A create too: an adopted guest, or one found again after a lost state, may wait for a restart.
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
