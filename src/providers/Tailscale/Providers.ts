import * as Provider from "alchemy/Provider";
import * as Layer from "effect/Layer";
import { Node, NodeProvider } from "./Node.ts";

export class Providers extends Provider.ProviderCollection<Providers>()("Tailscale") {}

/** Registers the Tailscale providers. They reach each node's machine through the stack's `SshClient`. */
export const providers = () =>
  Layer.effect(Providers, Provider.collection([Node])).pipe(Layer.provide(NodeProvider));
