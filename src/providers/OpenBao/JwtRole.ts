import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import { moved } from "../../lib/Moved.ts";
import type { Json } from "./Client.ts";
import { InvalidOpenBaoProps } from "./Errors.ts";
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
 * A role of a JWT auth method: which tokens may log in and what token they get. A setting removed from the props
 * goes back to OpenBao's default. It needs a bound audience, claim or subject, or any token of the issuer logs in.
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

const roleType = "OpenBao.JwtRole";

const invalid = (resourceType: string, prop: string, message: string) =>
  Effect.fail(InvalidOpenBaoProps.make({ resourceType, prop, message }));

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

const roleAt = (mount: string, name: string) => `auth/${mount}/role/${name}`;
const roleNoun = (mount: string, name: string) => `JWT role ${mount}/${name}`;

export const JwtRoleProvider = Provider.effect(
  JwtRole,
  Effect.gen(function* () {
    const fields = yield* makeFields;

    return JwtRole.Provider.of({
      list: () => Effect.succeed([]),

      read: Effect.fn(function* ({ olds, output }) {
        const { mount, name } = output ?? olds;
        const found = yield* fields.observe(roleAt(mount, name), roleNoun(mount, name));
        if (found === undefined) return undefined;
        const attributes: JwtRoleAttributes = { mount, name };
        return output !== undefined ? attributes : Unowned(attributes);
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        const before = output ?? olds;
        if (!isResolved(news)) {
          return moved({ news, before, keys: ["mount", "name"] })
            ? ({ action: "replace" } as const)
            : undefined;
        }
        const want = yield* desiredRole(news);
        if (want.mount !== before.mount || want.name !== before.name) {
          return { action: "replace" } as const;
        }
        const found = yield* fields.observe(
          roleAt(want.mount, want.name),
          roleNoun(want.mount, want.name),
        );
        return found === undefined || changedFields({ want: want.body, have: found }).length > 0
          ? ({ action: "update", stables: ["mount", "name"] } as const)
          : ({ action: "noop", stables: ["mount", "name"] } as const);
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
