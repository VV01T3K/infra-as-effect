// OpenBao.JwtAuth and OpenBao.JwtRole: logins with tokens an issuer signs (Forgejo Actions' ID tokens for CI). The
// JWT auth method and its issuer are one resource, apart from everything else OpenBao holds, so OpenBao comes up
// without the issuer and only the login waits for it (docs/plan.md, "Target architecture", recovery order; quirk 4):
// writing the configuration makes OpenBao fetch the issuer's keys.
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as Str from "effect/String";
import type { Json } from "./Client.ts";
import { InvalidOpenBaoProps, MountTypeMismatch } from "./Errors.ts";
import { makeTable } from "./Mount.ts";
import type { Providers } from "./Providers.ts";
import {
  changedFields,
  checkName,
  checkSeconds,
  checkTokenProps,
  makeFields,
  type TokenProps,
  tokenFields,
} from "./Role.ts";

export interface JwtAuthProps {
  /** Where the JWT auth method is enabled, without slashes around it, e.g. `jwt`. Changing it replaces it. */
  mount: string;
  /** What a token's `iss` claim must say, e.g. `https://git.lab.wsiwiec.com/api/actions`. */
  boundIssuer: string;
  /**
   * Where the issuer publishes its signing keys (JWKS). OpenBao fetches them there, also when the configuration is
   * written, so the issuer must answer. Set this or `publicKeys`.
   */
  jwksUrl?: string;
  /** CA certificate (PEM) that signed `jwksUrl`'s certificate, when no system CA did. @default "" */
  jwksCaPem?: string;
  /** The issuer's public keys (PEM), pinned instead of fetched. Set this or `jwksUrl`. */
  publicKeys?: ReadonlyArray<string>;
  /** Signing algorithms tokens may use; empty for RS256 only (OpenBao's default). @default [] */
  supportedAlgorithms?: ReadonlyArray<string>;
}

export interface JwtAuthAttributes {
  mount: string;
  /** OpenBao's ID of the auth method. */
  accessor: string;
  boundIssuer: string;
}

/**
 * A JWT auth method and the issuer it trusts: its name and where its keys come from. Each deploy enables the method
 * if it is missing, reads every setting and writes them all when one differs, OIDC settings included (set to
 * nothing), so a setting made by hand is put back. Removing the resource disables the method: its roles go, and
 * the issuer is trusted no more (OpenBao cannot delete a configuration on its own).
 *
 * @example
 * ```typescript
 * const forgejo = yield* OpenBao.JwtAuth("forgejo", {
 *   mount: "jwt",
 *   boundIssuer: "https://git.lab.wsiwiec.com/api/actions",
 *   jwksUrl: "https://git.lab.wsiwiec.com/api/actions/.well-known/keys",
 *   jwksCaPem: labCa,
 * });
 * ```
 */
export interface JwtAuth extends Resource<
  "OpenBao.JwtAuth",
  JwtAuthProps,
  JwtAuthAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const JwtAuth = Resource<JwtAuth>("OpenBao.JwtAuth");

export interface JwtRoleProps extends TokenProps {
  /** The JWT auth method's path: a `JwtAuth`'s `mount`, so the role waits for its issuer. */
  mount: string;
  /** The role's name, as a login names it. Changing it replaces the role. */
  name: string;
  /** Audiences (`aud`) a token must name one of. @default [] */
  boundAudiences?: ReadonlyArray<string>;
  /** Claims a token must carry, each with its value or one of a list of values. @default {} */
  boundClaims?: Readonly<Record<string, string | ReadonlyArray<string>>>;
  /** `string`: exact values; `glob`: `*` matches anything. @default "string" */
  boundClaimsType?: "string" | "glob";
  /** What a token's `sub` must be; empty for anything. @default "" */
  boundSubject?: string;
  /** The claim that names the login (its entity alias). @default "sub" */
  userClaim?: string;
  /** Claims copied into the token's metadata, claim to name. @default {} */
  claimMappings?: Readonly<Record<string, string>>;
  /** Clock allowances, in seconds: past `exp`, before `nbf`, and for both. @default 0 */
  expirationLeeway?: number;
  notBeforeLeeway?: number;
  clockSkewLeeway?: number;
}

export interface JwtRoleAttributes {
  mount: string;
  name: string;
}

/**
 * A role of a JWT auth method: which tokens may log in (their audience, subject and claims) and what token they
 * get. Each deploy reads every setting and writes them all when one differs: a setting removed from the props goes
 * back to OpenBao's default, and a change by hand is put back. Removing the resource deletes the role.
 *
 * A role needs at least one bound audience, claim or subject: one without would let any token of the issuer in.
 *
 * @example
 * ```typescript
 * const deploy = yield* OpenBao.JwtRole("ci-deploy", {
 *   mount: forgejo.mount,
 *   name: "ci-deploy",
 *   boundAudiences: ["https://bao.lab.wsiwiec.com"],
 *   boundClaims: { repository: "voitech/infra-as-effect", ref: "refs/heads/main" },
 *   tokenPolicies: ["ci-deploy"],
 *   tokenType: "batch",
 *   tokenTtl: 1800,
 * });
 * ```
 */
export interface JwtRole extends Resource<
  "OpenBao.JwtRole",
  JwtRoleProps,
  JwtRoleAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const JwtRole = Resource<JwtRole>("OpenBao.JwtRole");

const authType = "OpenBao.JwtAuth";
const roleType = "OpenBao.JwtRole";

const invalid = (resourceType: string, prop: string, message: string) =>
  Effect.fail(InvalidOpenBaoProps.make({ resourceType, prop, message }));

/** The configuration's mount and every field a write sends, or the prop that cannot be applied. */
const desiredAuth = Effect.fnUntraced(function* (props: JwtAuthProps) {
  const mount = yield* checkName({
    resourceType: authType,
    prop: "mount",
    value: props.mount,
    mount: true,
  });
  const keys = props.publicKeys ?? [];
  if ((props.jwksUrl === undefined) === (keys.length === 0)) {
    return yield* invalid(authType, "jwksUrl", "set exactly one of jwksUrl and publicKeys");
  }
  if (props.jwksCaPem !== undefined && props.jwksUrl === undefined) {
    return yield* invalid(authType, "jwksCaPem", "only applies with jwksUrl");
  }
  if (props.boundIssuer === "") {
    return yield* invalid(authType, "boundIssuer", "must name the issuer");
  }
  const body: Json = {
    bound_issuer: props.boundIssuer,
    jwks_url: props.jwksUrl ?? "",
    // OpenBao stores PEMs trimmed: sent so, they read back as written.
    jwks_ca_pem: Str.trim(props.jwksCaPem ?? ""),
    jwt_validation_pubkeys: Arr.map(keys, Str.trim),
    jwt_supported_algs: props.supportedAlgorithms ?? [],
    jwks_pairs: [],
    oidc_discovery_url: "",
    oidc_discovery_ca_pem: "",
    oidc_client_id: "",
    oidc_response_mode: "",
    oidc_response_types: [],
    default_role: "",
    override_allowed_server_names: [],
  };
  return { mount, body };
});

/** The role's identity and every field a write sends, or the prop that cannot be applied. */
const desiredRole = Effect.fnUntraced(function* (props: JwtRoleProps) {
  const mount = yield* checkName({
    resourceType: roleType,
    prop: "mount",
    value: props.mount,
    mount: true,
  });
  const name = yield* checkName({ resourceType: roleType, prop: "name", value: props.name });
  yield* checkTokenProps(roleType, props);
  for (const prop of ["expirationLeeway", "notBeforeLeeway", "clockSkewLeeway"] as const) {
    yield* checkSeconds({ resourceType: roleType, prop, value: props[prop] });
  }
  const audiences = props.boundAudiences ?? [];
  const claims = props.boundClaims ?? {};
  const subject = props.boundSubject ?? "";
  if (audiences.length === 0 && Record.isEmptyRecord(claims) && subject === "") {
    return yield* invalid(
      roleType,
      "boundAudiences",
      "bind at least one audience, claim or subject: without one, any token of the issuer logs in",
    );
  }
  const body: Json = {
    ...tokenFields(props),
    role_type: "jwt",
    bound_audiences: audiences,
    bound_claims: Record.map(claims, (value) =>
      typeof value === "string" ? value : Arr.fromIterable(value),
    ),
    bound_claims_type: props.boundClaimsType ?? "string",
    bound_subject: subject,
    user_claim: props.userClaim ?? "sub",
    user_claim_json_pointer: false,
    claim_mappings: props.claimMappings ?? {},
    groups_claim: "",
    expiration_leeway: props.expirationLeeway ?? 0,
    not_before_leeway: props.notBeforeLeeway ?? 0,
    clock_skew_leeway: props.clockSkewLeeway ?? 0,
    token_policies_template_claims: false,
    // OIDC settings, which a JWT role does not use: stated so one set by hand is put back.
    allowed_redirect_uris: [],
    oidc_scopes: [],
    verbose_oidc_logging: false,
    callback_mode: "client",
    oidc_disable_confirmation: false,
    max_age: 0,
  };
  return { mount, name, body };
});

const configAt = (mount: string) => `auth/${mount}/config`;
const configNoun = (mount: string) => `the JWT configuration of ${mount}`;
const roleAt = (mount: string, name: string) => `auth/${mount}/role/${name}`;
const roleNoun = (mount: string, name: string) => `JWT role ${mount}/${name}`;

export const JwtAuthProvider = Provider.effect(
  JwtAuth,
  Effect.gen(function* () {
    const fields = yield* makeFields;
    const table = yield* makeTable({ resourceType: authType, table: "auth", noun: "auth method" });

    /** The auth method at `mount` and its configuration; `undefined` if the method is missing. */
    const observe = Effect.fnUntraced(function* (mount: string) {
      const method = yield* table.observe(mount);
      if (method === undefined) return undefined;
      if (method.type !== "jwt") {
        return yield* MountTypeMismatch.make({ path: mount, expected: "jwt", found: method.type });
      }
      const config = yield* fields.observe(configAt(mount), configNoun(mount));
      return { accessor: method.accessor, description: method.description, config };
    });

    return JwtAuth.Provider.of({
      list: () => Effect.succeed([]),
      stables: ["mount"],

      read: Effect.fn(function* ({ olds, output }) {
        const mount = output?.mount ?? olds.mount;
        const found = yield* observe(mount);
        if (found === undefined) return undefined;
        const issuer = found.config?.["bound_issuer"];
        const attributes: JwtAuthAttributes = {
          mount,
          accessor: found.accessor,
          boundIssuer: typeof issuer === "string" ? issuer : "",
        };
        return output !== undefined ? attributes : Unowned(attributes);
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        if (!isResolved(news)) return undefined;
        const want = yield* desiredAuth(news);
        if (want.mount !== (output?.mount ?? olds.mount)) return { action: "replace" } as const;
        const found = yield* observe(want.mount);
        return found === undefined ||
          found.accessor !== output?.accessor ||
          // The method is written without one (table.ensure): one set by hand shows in the plan.
          found.description !== "" ||
          found.config === undefined ||
          changedFields({ want: want.body, have: found.config }).length > 0
          ? ({ action: "update", stables: ["mount"] } as const)
          : ({ action: "noop" } as const);
      }),

      reconcile: Effect.fn(function* ({ news, session }) {
        const want = yield* desiredAuth(news);
        const method = yield* table.ensure({ path: want.mount, type: "jwt" });
        const found = yield* fields.observe(configAt(want.mount), configNoun(want.mount));
        const changed =
          found === undefined ? ["(all)"] : changedFields({ want: want.body, have: found });
        if (changed.length > 0) {
          yield* session.note(`writing ${configNoun(want.mount)}: ${Arr.join(changed, ", ")}`);
          yield* fields.write(configAt(want.mount), configNoun(want.mount), want.body);
        }
        const attributes: JwtAuthAttributes = {
          mount: want.mount,
          accessor: method.accessor,
          boundIssuer: news.boundIssuer,
        };
        return attributes;
      }),

      delete: Effect.fn(function* ({ output }) {
        const found = yield* table.observe(output.mount);
        // Only the method this resource made or adopted: another one took the path since.
        if (found === undefined || found.accessor !== output.accessor) return;
        yield* table.disable(output.mount);
      }),
    });
  }),
);

export const JwtRoleProvider = Provider.effect(
  JwtRole,
  Effect.gen(function* () {
    const fields = yield* makeFields;

    return JwtRole.Provider.of({
      list: () => Effect.succeed([]),
      stables: ["mount", "name"],

      read: Effect.fn(function* ({ olds, output }) {
        const { mount, name } = output ?? olds;
        const found = yield* fields.observe(roleAt(mount, name), roleNoun(mount, name));
        if (found === undefined) return undefined;
        const attributes: JwtRoleAttributes = { mount, name };
        return output !== undefined ? attributes : Unowned(attributes);
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        if (!isResolved(news)) return undefined;
        const want = yield* desiredRole(news);
        const before = output ?? olds;
        if (want.mount !== before.mount || want.name !== before.name) {
          return { action: "replace" } as const;
        }
        const found = yield* fields.observe(
          roleAt(want.mount, want.name),
          roleNoun(want.mount, want.name),
        );
        return found === undefined || changedFields({ want: want.body, have: found }).length > 0
          ? ({ action: "update", stables: ["mount", "name"] } as const)
          : ({ action: "noop" } as const);
      }),

      reconcile: Effect.fn(function* ({ news, session }) {
        const want = yield* desiredRole(news);
        const path = roleAt(want.mount, want.name);
        const found = yield* fields.observe(path, roleNoun(want.mount, want.name));
        const changed =
          found === undefined ? ["(all)"] : changedFields({ want: want.body, have: found });
        if (changed.length > 0) {
          yield* session.note(
            `writing ${roleNoun(want.mount, want.name)}: ${Arr.join(changed, ", ")}`,
          );
          yield* fields.write(path, roleNoun(want.mount, want.name), want.body);
        }
        const attributes: JwtRoleAttributes = { mount: want.mount, name: want.name };
        return attributes;
      }),

      delete: Effect.fn(function* ({ output }) {
        yield* fields.remove(
          roleAt(output.mount, output.name),
          roleNoun(output.mount, output.name),
        );
      }),
    });
  }),
);
