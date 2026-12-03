// Technitium.Forwarders: where the cluster sends the names it does not serve.
import * as Settings from "@distilled.cloud/technitium/settings";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import type { Requirements } from "./Client.ts";
import type { ClusterAttributes } from "./Cluster.ts";
import { onPrimary, primaryKnown } from "./Primary.ts";
import type { Providers } from "./Providers.ts";

export type ForwarderProtocol = "Udp" | "Tcp" | "Tls" | "Https" | "Quic";

export interface ForwardersProps {
  cluster: ClusterAttributes;
  /** Addresses (or URLs, for `Https`), in the order Technitium is to use them. Empty: resolve recursively. */
  forwarders: string[];
  /** `Udp` when not set. */
  protocol?: ForwarderProtocol;
}

export interface ForwardersAttributes {
  forwarders: string[];
  protocol: ForwarderProtocol;
}

/**
 * The cluster's forwarders, a server setting: written on the primary, which passes it on to the secondaries with the
 * rest of its configuration. One per cluster; it overwrites whatever forwarders the cluster had. Removing the
 * resource leaves the cluster without forwarders, resolving recursively (Technitium's default).
 *
 * @example
 * ```typescript
 * yield* Technitium.Forwarders("forwarders", { cluster: dns, forwarders: ["9.9.9.9", "149.112.112.112"] });
 * ```
 */
export interface Forwarders extends Resource<
  "Technitium.Forwarders",
  ForwardersProps,
  ForwardersAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const Forwarders = Resource<Forwarders>("Technitium.Forwarders");

const wanted = (props: ForwardersProps): ForwardersAttributes => ({
  forwarders: [...props.forwarders],
  protocol: props.protocol ?? "Udp",
});

/** Technitium clears a list given as `false`. */
const listParam = (values: ReadonlyArray<string>) =>
  values.length === 0 ? "false" : Arr.join(values, ",");

/** Whether the server's settings already have the forwarders. */
const applied = (current: Settings.GetDnsSettingsResponse, target: ForwardersAttributes) =>
  Arr.makeEquivalence(Equal.asEquivalence<string>())(current.forwarders ?? [], target.forwarders) &&
  (target.forwarders.length === 0 || current.forwarderProtocol === target.protocol);

export const ForwardersProvider = Provider.effect(
  Forwarders,
  Effect.gen(function* () {
    // Calls run with the Login and HTTP client the stack provides when it builds the providers.
    const context = yield* Effect.context<Requirements>();
    return Forwarders.Provider.of({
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
            yield* progress.note(`forwarders: ${Arr.join(target.forwarders, ", ") || "none"}`);
            yield* api.call(
              "setting the forwarders",
              Settings.setDnsSettings({
                forwarders: listParam(target.forwarders),
                forwarderProtocol: target.protocol,
              }),
            );
          }),
        );
        return target;
      }, Effect.provideContext(context)),

      delete: Effect.fn(function* ({ olds }) {
        yield* onPrimary(olds.cluster, (api) =>
          api.call(
            "removing the forwarders",
            Settings.setDnsSettings({ forwarders: listParam([]), forwarderProtocol: "Udp" }),
          ),
        );
      }, Effect.provideContext(context)),
    });
  }),
);
