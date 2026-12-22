import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import type { Json } from "./Client.ts";
import type { Providers } from "./Providers.ts";
import { checkName, checkSeconds, makeRoleProvider } from "./Role.ts";

export interface PkiRoleProps {
  /** The PKI engine's path. Changing it replaces the role. */
  mount: string;
  /** The role's name, as `<mount>/issue/<name>` issues with it. Changing it replaces the role. */
  name: string;
  /** The names a certificate may be for: exactly these. */
  allowedNames: ReadonlyArray<string>;
  /** Longest lifetime of a certificate, in seconds, at most the engine's. */
  maxTtl: number;
}

export interface PkiRoleAttributes {
  mount: string;
  name: string;
}

/**
 * What a PKI engine issues: certificates for servers, for `allowedNames` and any IP address, with P-256 keys.
 *
 * @example
 * ```typescript
 * const services = yield* OpenBao.PkiRole("services", {
 *   mount: ca.mount,
 *   name: "services",
 *   allowedNames: ["git.lab.example.test"],
 *   maxTtl: 52 * 7 * 24 * 60 * 60,
 * });
 * ```
 */
export interface PkiRole extends Resource<
  "OpenBao.PkiRole",
  PkiRoleProps,
  PkiRoleAttributes,
  never,
  Providers
> {}

export const PkiRole = Resource<PkiRole>("OpenBao.PkiRole");

const roleType = "OpenBao.PkiRole";

/** The role's identity and every field a write sends, or the prop that cannot be applied. */
const desiredRole = Effect.fnUntraced(function* (props: PkiRoleProps) {
  const mount = yield* checkName({
    resourceType: roleType,
    prop: "mount",
    value: props.mount,
    mount: true,
  });
  const name = yield* checkName({ resourceType: roleType, prop: "name", value: props.name });
  yield* checkSeconds({ resourceType: roleType, prop: "maxTtl", value: props.maxTtl });
  const body: Json = {
    allowed_domains: props.allowedNames,
    allowed_domains_template: false,
    allow_bare_domains: true,
    allow_subdomains: false,
    allow_glob_domains: false,
    allow_wildcard_certificates: false,
    allow_any_name: false,
    allow_localhost: false,
    allow_ip_sans: true,
    enforce_hostnames: true,
    server_flag: true,
    client_flag: false,
    code_signing_flag: false,
    email_protection_flag: false,
    key_type: "ec",
    key_bits: 256,
    issuer_ref: "default",
    ttl: 0,
    max_ttl: props.maxTtl,
    // The state holds each certificate; OpenBao keeps no copy, as none is ever revoked.
    no_store: true,
  };
  return { mount, name, body };
});

export const PkiRoleProvider = Provider.effect(
  PkiRole,
  makeRoleProvider({
    roleAt: (mount, name) => `${mount}/roles/${name}`,
    roleNoun: (mount, name) => `PKI role ${mount}/${name}`,
    desiredRole,
  }).pipe(Effect.map((provider) => PkiRole.Provider.of(provider))),
);
