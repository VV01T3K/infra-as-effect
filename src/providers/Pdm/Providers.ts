import * as Provider from "alchemy/Provider";
import * as Layer from "effect/Layer";
import { Remote, RemoteProvider } from "./Remote.ts";

export class Providers extends Provider.ProviderCollection<Providers>()("Pdm") {}

/** Registers the Proxmox Datacenter Manager providers. They reach PDM's machine through the stack's `SshClient`. */
export const providers = () =>
  Layer.effect(Providers, Provider.collection([Remote])).pipe(Layer.provide(RemoteProvider));
