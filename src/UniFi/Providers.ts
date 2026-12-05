import * as ProviderLayer from "alchemy/Local/ProviderLayer";
import * as Provider from "alchemy/Provider";
import * as Layer from "effect/Layer";
import { FirewallPolicy, FirewallPolicyProvider } from "./FirewallPolicy.ts";
import { FirewallZone, FirewallZoneProvider } from "./FirewallZone.ts";
import { FixedClient, FixedClientProvider } from "./FixedClient.ts";
import { LiveRouter } from "./Live.ts";
import { LocalRouter } from "./Local.ts";
import { Network, NetworkProvider } from "./Network.ts";

export class Providers extends Provider.ProviderCollection<Providers>()("UniFi") {}

// One router per mode, shared by every resource (module-level references, so a stack build makes each once).
const live = <A, E, R>(provider: Layer.Layer<A, E, R>) => provider.pipe(Layer.provide(LiveRouter));
const local = <A, E, R>(provider: Layer.Layer<A, E, R>) =>
  provider.pipe(Layer.provide(LocalRouter));

const liveNetwork = live(NetworkProvider);
const localNetwork = local(NetworkProvider);
const liveZone = live(FirewallZoneProvider);
const localZone = local(FirewallZoneProvider);
const livePolicy = live(FirewallPolicyProvider);
const localPolicy = local(FirewallPolicyProvider);
const liveClient = live(FixedClientProvider);
const localClient = local(FixedClientProvider);

/**
 * Registers the UniFi resource providers, each with two implementations: `alchemy deploy` (live) calls the router
 * at the `RouterConnection` the stack provides, trusting only its pinned certificate; `alchemy dev` (local) changes
 * the in-memory router of `LocalRouterOptions`. A run builds only the mode it uses.
 */
export const providers = Layer.effect(
  Providers,
  Provider.collection([Network, FirewallZone, FirewallPolicy, FixedClient]),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      ProviderLayer.dual(Network, { live: () => liveNetwork, local: () => localNetwork }),
      ProviderLayer.dual(FirewallZone, { live: () => liveZone, local: () => localZone }),
      ProviderLayer.dual(FirewallPolicy, { live: () => livePolicy, local: () => localPolicy }),
      ProviderLayer.dual(FixedClient, { live: () => liveClient, local: () => localClient }),
    ),
  ),
);
