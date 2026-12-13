import * as Provider from "alchemy/Provider";
import * as Layer from "effect/Layer";
import { Blocklists, BlocklistsProvider } from "./Blocklists.ts";
import { Cluster, ClusterProvider } from "./Cluster.ts";
import { Forwarders, ForwardersProvider } from "./Forwarders.ts";
import { PrimaryHintLayer } from "./Primary.ts";
import { Record, RecordProvider } from "./Record.ts";
import { Zone, ZoneProvider } from "./Zone.ts";

export class Providers extends Provider.ProviderCollection<Providers>()("Technitium") {}

/** Registers the Technitium providers. They call each node with the stack's `Credentials` and HTTP client. */
export const providers = () =>
  Provider.collection([Cluster, Zone, Record, Forwarders, Blocklists]).pipe(
    Layer.effect(Providers),
    Layer.provide(
      Layer.mergeAll(
        Layer.fresh(ClusterProvider),
        Layer.fresh(ZoneProvider),
        Layer.fresh(RecordProvider),
        Layer.fresh(ForwardersProvider),
        Layer.fresh(BlocklistsProvider),
      ).pipe(Layer.provide(Layer.fresh(PrimaryHintLayer))),
    ),
    Layer.fresh,
  );
