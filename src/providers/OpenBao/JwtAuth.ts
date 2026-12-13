import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Str from "effect/String";
import { moved } from "../../lib/Moved.ts";
import type { Json } from "./Client.ts";
import { InvalidOpenBaoProps, MountTypeMismatch } from "./Errors.ts";
import { makeTable } from "./MountTable.ts";
import type { Providers } from "./Providers.ts";
import { changedFields, checkName, makeFields } from "./Role.ts";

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
 * A JWT auth method and the issuer it trusts. Its own resource so OpenBao comes up without the issuer: writing the
 * configuration makes OpenBao fetch the issuer's keys. Removing the resource disables the method and its roles.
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

const authType = "OpenBao.JwtAuth";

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

const configAt = (mount: string) => `auth/${mount}/config`;
const configNoun = (mount: string) => `the JWT configuration of ${mount}`;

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
      // No static stables: when the diff can't run (its inputs aren't known yet), Alchemy would hand `mount` on
      // without waiting, and what is written under it could go first. The diff says what is stable when it runs.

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
        const before = { mount: output?.mount ?? olds.mount };
        if (!isResolved(news)) {
          return moved({ news, before: before, keys: ["mount"] })
            ? ({ action: "replace" } as const)
            : undefined;
        }
        const want = yield* desiredAuth(news);
        if (want.mount !== before.mount) return { action: "replace" } as const;
        const found = yield* observe(want.mount);
        // Gone since the last deploy: enabled again. Nothing is stable, so roles on it wait for the method.
        if (found === undefined) return { action: "update", stables: [] } as const;
        return found.accessor !== output?.accessor ||
          // The method is written without one (table.ensure): one set by hand shows in the plan.
          found.description !== "" ||
          found.config === undefined ||
          changedFields({ want: want.body, have: found.config }).length > 0
          ? ({ action: "update", stables: ["mount"] } as const)
          : ({ action: "noop", stables: ["mount"] } as const);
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
