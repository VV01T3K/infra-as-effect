import { KeyPair, KeyPairProvider } from "alchemy/KeyPair";
import * as Provider from "alchemy/Provider";
import * as Layer from "effect/Layer";

export class Providers extends Provider.ProviderCollection<Providers>()("Components") {}

/**
 * The providers components need beyond Host and Docker: Alchemy's `KeyPair`, which makes the restic clients' keys
 * (Restic.WriterKey).
 */
export const providers = Layer.effect(Providers, Provider.collection([KeyPair])).pipe(
  Layer.provide(KeyPairProvider()),
);
