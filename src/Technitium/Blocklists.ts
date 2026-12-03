// Technitium.Blocklists: the lists of names the cluster blocks.
import * as Settings from "@distilled.cloud/technitium/settings";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Order from "effect/Order";
import type { Requirements } from "./Client.ts";
import type { ClusterAttributes } from "./Cluster.ts";
import { onPrimary, primaryKnown } from "./Primary.ts";
import type { Providers } from "./Providers.ts";

export interface BlocklistsProps {
  cluster: ClusterAttributes;
  /** URLs of hosts files, plain domain lists or Adblock (`||domain^`) lists. */
  urls: string[];
  /** How often Technitium downloads them again; 24 hours when not set. */
  updateIntervalHours?: number;
}

export interface BlocklistsAttributes {
  urls: string[];
  updateIntervalHours: number;
}

/**
 * The cluster's blocklists, a server setting: written on the primary, which passes it on to the secondaries with the
 * rest of its configuration. One per cluster: it turns blocking on and replaces whatever lists the cluster had.
 * Removing the resource removes the lists.
 *
 * @example
 * ```typescript
 * yield* Technitium.Blocklists("blocklists", {
 *   cluster: dns,
 *   urls: ["https://adguardteam.github.io/HostlistsRegistry/assets/filter_1.txt"],
 * });
 * ```
 */
export interface Blocklists extends Resource<
  "Technitium.Blocklists",
  BlocklistsProps,
  BlocklistsAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const Blocklists = Resource<Blocklists>("Technitium.Blocklists");

const wanted = (props: BlocklistsProps): BlocklistsAttributes => ({
  urls: Arr.sort(Arr.dedupe(props.urls), Order.String),
  updateIntervalHours: props.updateIntervalHours ?? 24,
});

/** Technitium clears a list given as `false`. */
const listParam = (values: ReadonlyArray<string>) =>
  values.length === 0 ? "false" : Arr.join(values, ",");

/** Whether the server's settings already block with the lists. */
const applied = (current: Settings.GetDnsSettingsResponse, target: BlocklistsAttributes) =>
  current.enableBlocking === true &&
  Arr.makeEquivalence(Equal.asEquivalence<string>())(
    Arr.sort(current.blockListUrls ?? [], Order.String),
    target.urls,
  ) &&
  current.blockListUpdateIntervalHours === target.updateIntervalHours;

export const BlocklistsProvider = Provider.effect(
  Blocklists,
  Effect.gen(function* () {
    // Calls run with the Login and HTTP client the stack provides when it builds the providers.
    const context = yield* Effect.context<Requirements>();
    return Blocklists.Provider.of({
      list: () => Effect.succeed([]),

      diff: Effect.fn(function* ({ news }) {
        if (!isResolved(news)) return undefined;
        const target = wanted(news);
        // The cluster changes in this deploy: its primary is read when this applies.
        if (!primaryKnown(news.cluster)) return { action: "update" } as const;
        const current = yield* onPrimary(news.cluster, (api) =>
          api.call("reading the settings", Settings.getDnsSettings({})),
        );
        return applied(current, target)
          ? ({ action: "noop" } as const)
          : ({ action: "update" } as const);
      }, Effect.provideContext(context)),

      reconcile: Effect.fn(function* ({ news, session: progress }) {
        const target = wanted(news);
        yield* onPrimary(news.cluster, (api) =>
          Effect.gen(function* () {
            const current = yield* api.call("reading the settings", Settings.getDnsSettings({}));
            if (applied(current, target)) return;
            yield* progress.note(`blocking with ${target.urls.length} lists`);
            yield* api.call(
              "setting the blocklists",
              Settings.setDnsSettings({
                enableBlocking: true,
                blockListUrls: listParam(target.urls),
                blockListUpdateIntervalHours: target.updateIntervalHours,
              }),
            );
          }),
        );
        return target;
      }, Effect.provideContext(context)),

      delete: Effect.fn(function* ({ olds }) {
        yield* onPrimary(olds.cluster, (api) =>
          api.call(
            "removing the blocklists",
            Settings.setDnsSettings({ blockListUrls: listParam([]) }),
          ),
        );
      }, Effect.provideContext(context)),
    });
  }),
);
