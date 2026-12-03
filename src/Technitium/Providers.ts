import * as Provider from "alchemy/Provider";
import * as Layer from "effect/Layer";
import { Blocklists, BlocklistsProvider } from "./Blocklists.ts";
import { Cluster, ClusterProvider } from "./Cluster.ts";
import { Forwarders, ForwardersProvider } from "./Forwarders.ts";
import { Record, RecordProvider } from "./Record.ts";
import { Zone, ZoneProvider } from "./Zone.ts";

export class Providers extends Provider.ProviderCollection<Providers>()("Technitium") {}

/**
 * Registers the Technitium resource providers. One implementation for every stage: they call each node's web
 * service with the `Login` and the HTTP client the stack provides (and, for nodes whose certificates a private CA
 * signed, `FetchHttpClient.RequestInit`).
 */
export const providers = Layer.effect(
  Providers,
  Provider.collection([Cluster, Zone, Record, Forwarders, Blocklists]),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      ClusterProvider,
      ZoneProvider,
      RecordProvider,
      ForwardersProvider,
      BlocklistsProvider,
    ),
  ),
);
