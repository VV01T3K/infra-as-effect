import * as Allowed from "@distilled.cloud/technitium/allowed";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Str from "effect/String";
import type { Requirements, Session } from "./Client.ts";
import type { ClusterAttributes } from "./Cluster.ts";
import { onPrimary, primaryKnown } from "./Primary.ts";
import type { Providers } from "./Providers.ts";

export interface AllowedDomainProps {
  cluster: ClusterAttributes;
  /** Answered with every name below it, whatever blocklist has it. Changing it replaces the resource. */
  domain: string;
}

export interface AllowedDomainAttributes {
  domain: string;
}

/**
 * A domain no blocklist blocks, written on the cluster's primary, which syncs it to the secondaries. One allowed
 * before the first deploy is taken over only when adopted.
 *
 * @example
 * ```typescript
 * yield* Technitium.AllowedDomain("errors", { cluster: dns, domain: "ingest.example.com" });
 * ```
 */
export interface AllowedDomain extends Resource<
  "Technitium.AllowedDomain",
  AllowedDomainProps,
  AllowedDomainAttributes,
  never,
  Providers
> {}

export const AllowedDomain = Resource<AllowedDomain>("Technitium.AllowedDomain");

/** Whether the node allows `domain` itself: Technitium keeps each allowed domain as a zone, with a SOA record. */
const isAllowed = (api: Session, domain: string) =>
  api
    .call(`reading whether ${domain} is allowed`, Allowed.listAllowedZones({ domain }))
    .pipe(
      Effect.map((found) =>
        Arr.some(
          found.records,
          (record) => record.type === "SOA" && Str.toLowerCase(record.name) === domain,
        ),
      ),
    );

export const AllowedDomainProvider = Provider.effect(
  AllowedDomain,
  Effect.gen(function* () {
    // Calls run with the credentials and HTTP client the stack provides when it builds the providers.
    const context = yield* Effect.context<Requirements>();
    return AllowedDomain.Provider.of({
      list: () => Effect.succeed([]),
      stables: ["domain"],

      read: Effect.fn(function* ({ olds, output }) {
        const domain = Str.toLowerCase(olds.domain);
        const allowed = yield* onPrimary(olds.cluster, (api) => isAllowed(api, domain));
        if (!allowed) return undefined;
        return output === undefined ? Unowned({ domain }) : { domain };
      }, Effect.provideContext(context)),

      diff: Effect.fn(function* ({ olds, news, output }) {
        if (!isResolved(news)) return undefined;
        const domain = Str.toLowerCase(news.domain);
        if ((output?.domain ?? Str.toLowerCase(olds.domain)) !== domain) {
          return { action: "replace" } as const;
        }
        // The cluster changes in this deploy: its primary is read when this applies.
        if (!primaryKnown(news.cluster)) return { action: "update" as const, stables: ["domain"] };
        const allowed = yield* onPrimary(news.cluster, (api) => isAllowed(api, domain));
        return allowed
          ? ({ action: "noop" } as const)
          : { action: "update" as const, stables: ["domain"] };
      }, Effect.provideContext(context)),

      reconcile: Effect.fn(function* ({ news }) {
        const domain = Str.toLowerCase(news.domain);
        yield* onPrimary(news.cluster, (api) =>
          Effect.gen(function* () {
            if (yield* isAllowed(api, domain)) return;
            yield* api.call(`allowing ${domain}`, Allowed.allowZone({ domain }));
          }),
        );
        return { domain };
      }, Effect.provideContext(context)),

      delete: Effect.fn(function* ({ olds, output }) {
        yield* onPrimary(olds.cluster, (api) =>
          Effect.gen(function* () {
            if (!(yield* isAllowed(api, output.domain))) return;
            yield* api.call(
              `no longer allowing ${output.domain}`,
              Allowed.deleteAllowedZone({ domain: output.domain }),
            );
          }),
        );
      }, Effect.provideContext(context)),
    });
  }),
);
