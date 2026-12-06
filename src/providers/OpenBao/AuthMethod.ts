import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { type MountAttributes, makeProvider } from "./MountTable.ts";
import type { Providers } from "./Providers.ts";

export interface AuthMethodProps {
  /** Where the method is enabled, without slashes around it, e.g. `approle`. Changing it replaces it. */
  path: string;
  /** `approle`: logins for machines with a role ID and secret ID. JWT logins are `JwtAuth`'s, with their issuer. */
  type: "approle";
  /** @default "" */
  description?: string;
}

/**
 * An auth method at a path; one of another type there fails the deploy. Removing the resource disables it, which
 * deletes its roles and revokes the tokens it issued.
 *
 * @example
 * ```typescript
 * const approle = yield* OpenBao.AuthMethod("approle", { path: "approle", type: "approle" });
 * ```
 */
export interface AuthMethod extends Resource<
  "OpenBao.AuthMethod",
  AuthMethodProps,
  MountAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const AuthMethod = Resource<AuthMethod>("OpenBao.AuthMethod");

export const AuthMethodProvider = Provider.effect(
  AuthMethod,
  makeProvider<AuthMethodProps>({
    resourceType: "OpenBao.AuthMethod",
    table: "auth",
    noun: "auth method",
  }).pipe(Effect.map((provider) => AuthMethod.Provider.of(provider))),
);
