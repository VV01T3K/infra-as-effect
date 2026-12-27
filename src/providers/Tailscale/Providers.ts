import * as Provider from "alchemy/Provider";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import { Node, NodeProvider } from "./Node.ts";

export class Providers extends Provider.ProviderCollection<Providers>()("Tailscale") {}

/**
 * Registers the Tailscale providers. They reach each node's machine through the stack's `SshClient`, and Tailscale's API
 * with its `Credentials`, only when a node logs in.
 */
export const providers = () =>
  Layer.effect(Providers, Provider.collection([Node])).pipe(
    Layer.provide(NodeProvider),
    Layer.provide(FetchHttpClient.layer),
  );
