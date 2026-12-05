// Forgejo.Instance: the Forgejo a deploy logs in to, once it answers. What depends on Forgejo without calling it
// through this provider (OpenBao, fetching the keys Forgejo signs job tokens with) waits for it here.
import * as Misc from "@distilled.cloud/forgejo/miscellaneous";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { type Connection, type Session, session } from "./Client.ts";
import type { Providers } from "./Providers.ts";

export interface InstanceProps {
  /** The Forgejo, and the administrator the deploy logs in as. */
  forgejo: Connection;
}

export interface InstanceAttributes {
  /** Forgejo's address, its `ROOT_URL`. */
  url: string;
  /** What Forgejo answers as its version. */
  version: string;
  /** What Forgejo writes into every Forgejo Actions job token as `iss`. */
  issuer: string;
  /** Where Forgejo publishes the keys it signs job tokens with. */
  jwksUrl: string;
}

/**
 * Forgejo, up: a deploy reaches it only once Forgejo answers its health check and the administrator logs in. It makes
 * nothing in Forgejo and removes nothing. Its outputs are for what Forgejo's own resources do not cover, such as
 * OpenBao's login for CI, which fetches Forgejo's keys as soon as it is configured.
 *
 * @example
 * ```typescript
 * const up = yield* Forgejo.Instance("up", { forgejo });
 * yield* OpenBao.JwtAuth("ci", { boundIssuer: up.issuer, jwksUrl: up.jwksUrl, ... });
 * ```
 */
export interface Instance extends Resource<
  "Forgejo.Instance",
  InstanceProps,
  InstanceAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const Instance = Resource<Instance>("Forgejo.Instance");

const observe = Effect.fnUntraced(function* (forgejo: Session) {
  const found = yield* forgejo.call("reading Forgejo's version", Misc.getVersion({}));
  const root = `${forgejo.url}/`;
  const attributes: InstanceAttributes = {
    url: root,
    version: found.version ?? "",
    issuer: `${root}api/actions`,
    jwksUrl: `${root}api/actions/.well-known/keys`,
  };
  return attributes;
});

export const InstanceProvider = Provider.effect(
  Instance,
  Effect.gen(function* () {
    return Instance.Provider.of({
      list: () => Effect.succeed([]),

      // Only one this resource deployed: there is nothing to take over.
      read: Effect.fn(function* ({ olds, output }) {
        if (output === undefined) return undefined;
        return yield* session(olds.forgejo).pipe(Effect.flatMap(observe));
      }),

      diff: Effect.fn(function* ({ news, output }) {
        if (!isResolved(news)) return undefined;
        if (output === undefined) return { action: "update" } as const;
        const now = yield* session(news.forgejo).pipe(Effect.flatMap(observe));
        return now.url === output.url && now.version === output.version
          ? ({ action: "noop" } as const)
          : ({ action: "update" } as const);
      }),

      reconcile: Effect.fn(function* ({ news }) {
        return yield* session(news.forgejo).pipe(Effect.flatMap(observe));
      }),

      delete: () => Effect.void,
    });
  }),
);
