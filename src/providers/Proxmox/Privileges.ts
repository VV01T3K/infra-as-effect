import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { InsufficientPrivileges } from "./Errors.ts";
import type { ProxmoxNode } from "./Node.ts";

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
export const makePrivilegeCheck = (pve: ProxmoxNode["Service"]) => {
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
