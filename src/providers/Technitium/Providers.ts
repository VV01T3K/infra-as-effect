import * as Provider from "alchemy/Provider";
import * as Layer from "effect/Layer";
import { AllowedDomain, AllowedDomainProvider } from "./AllowedDomain.ts";
import { Blocklists, BlocklistsProvider } from "./Blocklists.ts";
import { Cluster, ClusterProvider } from "./Cluster.ts";
import { Forwarders, ForwardersProvider } from "./Forwarders.ts";
import { Record, RecordProvider } from "./Record.ts";
import { Zone, ZoneProvider } from "./Zone.ts";

export class Providers extends Provider.ProviderCollection<Providers>()("Technitium") {}

/** Registers the Technitium providers. They call each node with the stack's `Credentials` and HTTP client. */
export const providers = () =>
  Layer.effect(
    Providers,
    Provider.collection([Cluster, Zone, Record, Forwarders, Blocklists, AllowedDomain]),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        ClusterProvider,
        ZoneProvider,
        RecordProvider,
        ForwardersProvider,
        BlocklistsProvider,
        AllowedDomainProvider,
      ),
    ),
  );
