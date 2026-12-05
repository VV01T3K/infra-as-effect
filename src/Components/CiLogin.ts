// CI's login to OpenBao: a JWT auth method trusting Forgejo's job tokens. Separate from OpenBao, so OpenBao comes
// up alone; it fetches Forgejo's keys from Forgejo directly, never through the proxy.
import type { Input } from "alchemy/Input";
import * as Namespace from "alchemy/Namespace";
import * as Output from "alchemy/Output";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as OpenBao from "../OpenBao/index.ts";

/** Which jobs may log in to a role, and what they get. */
export interface CiRole {
  /**
   * The repository whose jobs may log in: its `owner/name`, and Forgejo's ID of it (a `Forgejo.Repository`'s `id`), so
   * a repository made again under the name is refused.
   */
  readonly repository: { readonly fullName: Input<string>; readonly id: Input<number> };
  /** The only ref they may run on, e.g. `refs/heads/main`. */
  readonly ref: string;
  /**
   * The events that may start them. Leave out `pull_request_target`: it runs on the base branch with a pull request's
   * input.
   */
  readonly events: ReadonlyArray<string>;
  /**
   * Addresses (CIDR) a login may come from, and its token be used from: the runner the role is for. The job token
   * names no runner, so this is what keeps another runner's jobs out.
   */
  readonly sourceAddresses: ReadonlyArray<string>;
  /** Policies the login's token carries. */
  readonly policies: ReadonlyArray<Input<string>>;
  /**
   * Lifetime of the login's token, in seconds: a batch token, not renewable, without the `default` policy.
   * @default 600
   */
  readonly ttl?: number;
}

export interface CiLoginProps {
  /** The Forgejo whose job tokens are trusted: what `Forgejo(...)` returns. */
  readonly forgejo: {
    /** What Forgejo writes into its tokens as `iss`. */
    readonly issuer: Input<string>;
    /** Where Forgejo publishes its signing keys, at Forgejo's own address. */
    readonly jwksUrl: Input<string>;
    /** The CA that signed Forgejo's certificate (PEM). */
    readonly ca: string;
  };
  /**
   * The audience jobs ask their token for (`audience=` on the token request). Forgejo's default is the same for all
   * of an owner's tokens, so a role asks for its own.
   */
  readonly audience: string;
  /** The roles, by name. */
  readonly roles: Readonly<Record<string, CiRole>>;
  /**
   * Where the JWT auth method is mounted.
   * @default "jwt"
   */
  readonly mount?: string;
}

/**
 * The JWT auth method trusting `forgejo`'s job tokens, and its `roles`. Returns the auth method and the roles.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const CiLogin = (id: string, props: CiLoginProps) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const auth = yield* OpenBao.JwtAuth("auth", {
        mount: props.mount ?? "jwt",
        boundIssuer: props.forgejo.issuer,
        jwksUrl: props.forgejo.jwksUrl,
        jwksCaPem: props.forgejo.ca,
        // What Forgejo signs with.
        supportedAlgorithms: ["RS256"],
      });
      const roles = yield* Effect.forEach(
        Record.toEntries(props.roles),
        ([name, role]) =>
          OpenBao.JwtRole(`role-${name}`, {
            mount: auth.mount,
            name,
            boundAudiences: [props.audience],
            boundClaims: {
              repository: role.repository.fullName,
              repository_id: Output.interpolate`${role.repository.id}`,
              ref: role.ref,
              event_name: Arr.fromIterable(role.events),
            },
            tokenBoundCidrs: role.sourceAddresses,
            tokenPolicies: role.policies,
            tokenNoDefaultPolicy: true,
            tokenType: "batch",
            tokenTtl: role.ttl ?? 600,
          }),
        { concurrency: 1 },
      );
      return { auth, roles };
    }),
  );
