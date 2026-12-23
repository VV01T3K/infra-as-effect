import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { type MountAttributes, makeProvider } from "./MountTable.ts";
import type { Providers } from "./Providers.ts";

export interface SecretsMountProps {
  /** Where the engine is enabled, without slashes around it, e.g. `kv` or `ssh-user`. Changing it replaces the mount. */
  path: string;
  /** `kv-v2`: secrets with versions; `ssh`: an SSH certificate authority; `pki`: a TLS one. */
  type: "kv-v2" | "ssh" | "pki";
  /** @default "" */
  description?: string;
  /** The longest anything it issues may last, in seconds. None: as the engine has it (32 days, for a new one). */
  maxTtl?: number;
}

/**
 * A secrets engine at a path. One of another type there fails the deploy: changing it would delete its secrets.
 * A deploy that would remove it is refused (`protect`); `RemovalPolicy.destroy()` disables it and deletes its secrets.
 *
 * @example
 * ```typescript
 * const kv = yield* OpenBao.SecretsMount("kv", { path: "kv", type: "kv-v2" });
 * ```
 */
export interface SecretsMount extends Resource<
  "OpenBao.SecretsMount",
  SecretsMountProps,
  MountAttributes,
  never,
  Providers
> {}

export const SecretsMount = Resource<SecretsMount>("OpenBao.SecretsMount", {
  defaultRemovalPolicy: "protect",
});

export const SecretsMountProvider = Provider.effect(
  SecretsMount,
  makeProvider<SecretsMountProps>({
    resourceType: "OpenBao.SecretsMount",
    table: "mounts",
    noun: "secrets engine",
  }).pipe(Effect.map((provider) => SecretsMount.Provider.of(provider))),
);
