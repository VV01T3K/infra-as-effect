import * as ProviderLayer from "alchemy/Local/ProviderLayer";
import * as Provider from "alchemy/Provider";
import * as Layer from "effect/Layer";
import { LiveNode } from "./Live.ts";
import { LocalNode } from "./Local.ts";
import { LxcGuest, LxcGuestProvider } from "./LxcGuest.ts";
import { LxcRestart, LxcRestartProvider } from "./LxcRestart.ts";

export class Providers extends Provider.ProviderCollection<Providers>()("Proxmox") {}

// One node per mode, shared by both resources (module-level references, so a stack build makes each once).
const liveGuest = LxcGuestProvider.pipe(Layer.provide(LiveNode));
const liveRestart = LxcRestartProvider.pipe(Layer.provide(LiveNode));
const localGuest = LxcGuestProvider.pipe(Layer.provide(LocalNode));
const localRestart = LxcRestartProvider.pipe(Layer.provide(LocalNode));

/**
 * Registers the Proxmox providers: `alchemy deploy` calls the Proxmox VE API with the stack's `Credentials`;
 * `alchemy dev` runs guests as dev-guest containers (`LocalNodeOptions`).
 */
export const providers = () =>
  Layer.effect(Providers, Provider.collection([LxcGuest, LxcRestart])).pipe(
    Layer.provide(
      Layer.mergeAll(
        ProviderLayer.dual(LxcGuest, { live: () => liveGuest, local: () => localGuest }),
        ProviderLayer.dual(LxcRestart, { live: () => liveRestart, local: () => localRestart }),
      ),
    ),
  );
