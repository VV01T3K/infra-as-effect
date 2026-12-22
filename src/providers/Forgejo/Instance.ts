import * as Misc from "@distilled.cloud/forgejo/miscellaneous";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { type Connection, type Session, session, waitUntilReady } from "./Client.ts";
import type { Providers } from "./Providers.ts";

export interface InstanceProps {
  /** The Forgejo, and the administrator the deploy logs in as. */
  forgejo: Connection;
  /**
   * Its `ROOT_URL`, which its job tokens name, when `forgejo` reaches it at another address.
   * @default forgejo.url
   */
  rootUrl?: string;
  /** Changes when Forgejo is replaced, e.g. its container's id: the next deploy waits for the new one. */
  revision?: string;
}

export interface InstanceAttributes {
  /** Where the deploy reaches Forgejo. */
  url: string;
  /** What Forgejo answers as its version. */
  version: string;
  /** What Forgejo writes into every Forgejo Actions job token as `iss`. */
  issuer: string;
  /** Where Forgejo publishes the keys it signs job tokens with. */
  jwksUrl: string;
}

/**
 * Forgejo, up: ready once it answers its health check and the administrator logs in. It makes and removes nothing.
 * The only wait for Forgejo: the other Forgejo resources fail when it doesn't answer (after the client's few
 * retries), so give them a connection that depends on this resource. What depends on Forgejo without this provider
 * (OpenBao fetching its job-token keys) waits on it too.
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

export const Instance = Resource<Instance>("Forgejo.Instance");

const observe = Effect.fnUntraced(function* (forgejo: Session, rootUrl: string | undefined) {
  const found = yield* forgejo.call("reading Forgejo's version", Misc.getVersion({}));
  const root = `${forgejo.url}/`;
  const attributes: InstanceAttributes = {
    url: root,
    version: found.version ?? "",
    issuer: `${rootUrl ?? root}api/actions`,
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
        return yield* session(olds.forgejo).pipe(
          Effect.flatMap((forgejo) => observe(forgejo, olds.rootUrl)),
        );
      }),

      diff: Effect.fn(function* ({ news, olds, output }) {
        if (!isResolved(news)) return undefined;
        if (output === undefined || news.revision !== olds.revision) {
          return { action: "update" } as const;
        }
        const now = yield* session(news.forgejo).pipe(
          Effect.flatMap((forgejo) => observe(forgejo, news.rootUrl)),
        );
        return now.url === output.url &&
          now.issuer === output.issuer &&
          now.version === output.version
          ? ({ action: "noop" } as const)
          : ({ action: "update" } as const);
      }),

      reconcile: Effect.fn(function* ({ news }) {
        yield* waitUntilReady(news.forgejo);
        return yield* session(news.forgejo).pipe(
          Effect.flatMap((forgejo) => observe(forgejo, news.rootUrl)),
        );
      }),

      delete: () => Effect.void,
    });
  }),
);
