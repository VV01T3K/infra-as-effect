import type { InputProps } from "alchemy/Input";
import * as Effect from "effect/Effect";
import type { LxcProps } from "./Config.ts";
import { LxcGuest } from "./LxcGuest.ts";
import { LxcRestart } from "./LxcRestart.ts";

export type { BindMount, Device, LxcProps, MountPoint, Network } from "./Config.ts";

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
