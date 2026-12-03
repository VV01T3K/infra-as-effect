import * as Provider from "alchemy/Provider";
import * as Layer from "effect/Layer";
import { Command, CommandProvider } from "./Command.ts";
import { File, FileProvider } from "./File.ts";
import { Package, PackageProvider } from "./Package.ts";
import { Service, ServiceProvider } from "./Service.ts";

export class Providers extends Provider.ProviderCollection<Providers>()("Host") {}

/**
 * Registers the Host resource providers. They reach every host through the `SshClient` the stack provides,
 * which keeps one connection per host for the whole deploy.
 */
export const providers = Layer.effect(
  Providers,
  Provider.collection([File, Package, Service, Command]),
).pipe(
  Layer.provide(Layer.mergeAll(FileProvider, PackageProvider, ServiceProvider, CommandProvider)),
);
