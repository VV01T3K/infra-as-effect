import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import type { Input } from "alchemy/Input";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Str from "effect/String";
import { InvalidUniFiProps, PortNotAdopted, PortNotFound } from "./Errors.ts";
import { idByName } from "./Object.ts";
import type { Providers } from "./Providers.ts";
import { isPort, type PortSpec, Router, type StoredPort } from "./Router.ts";

export interface DevicePortProps {
  /** The MAC address of the device the port is on (a switch, or the gateway); any case. A new one replaces it. */
  readonly device: string;
  /** The port's number on the device, from 1. A new one replaces the resource. */
  readonly index: number;
  /** The name the router shows. */
  readonly name: string;
  /** The untagged network, by name (`Network(...).name`). */
  readonly network: string;
  /**
   * The networks it also carries, tagged: every one (a trunk), none, the chosen few set on the router by hand
   * (`customize`), or the port is off.
   * @default "all"
   */
  readonly forward?: PortSpec["forward"];
  /**
   * Whether tagged traffic of networks made later is let through.
   * @default "auto"
   */
  readonly taggedVlanMgmt?: PortSpec["taggedVlanMgmt"];
  /**
   * The router's `setting_preference`: its own choice of the port's link settings, or the ones set by hand.
   * @default "auto"
   */
  readonly settingPreference?: PortSpec["settingPreference"];
}

/** The port's settings as the router has them: none of its own (no override) leaves all but the name undefined. */
export interface DevicePortAttributes {
  /** Lowercase. */
  readonly device: string;
  readonly index: number;
  readonly name: string;
  /** The untagged network, by id. */
  readonly nativeNetworkId: string | undefined;
  readonly forward: string | undefined;
  readonly taggedVlanMgmt: string | undefined;
  readonly settingPreference: string | undefined;
}

/**
 * A port of a device the router manages: its name and networks. Other settings of the port (PoE, speed, the tagged
 * networks a `customize` port carries) stay as the router has them. A port is always there while its device is, so
 * the first deploy takes it over only when adopted; removing the resource leaves the port's settings as they are.
 *
 * @example
 * ```typescript
 * yield* UniFi.DevicePort("switch-3", {
 *   device: "aa:bb:cc:dd:ee:01",
 *   index: 3,
 *   name: "torus",
 *   network: management.name,
 * });
 * ```
 */
export interface DevicePort extends Resource<
  "UniFi.DevicePort",
  DevicePortProps,
  DevicePortAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const DevicePort = Resource<DevicePort>("UniFi.DevicePort");

const invalid = (prop: string, reason: string) =>
  InvalidUniFiProps.make({ resourceType: "UniFi.DevicePort", prop, reason });

const mac = /^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/;
const isPortNumber = (index: number) => Number.isInteger(index) && index >= 1;

const validate = Effect.fnUntraced(function* (props: DevicePortProps) {
  const device = Str.toLowerCase(props.device);
  if (!mac.test(device)) {
    return yield* invalid("device", `${props.device} is not a MAC address (aa:bb:cc:dd:ee:ff)`);
  }
  if (!isPortNumber(props.index)) {
    return yield* invalid("index", `${props.index} is not a port number (1 and up)`);
  }
  if (Str.trim(props.network) === "") return yield* invalid("network", "is empty");
  return { ...props, device };
});

const attributesOf = ({ device, index, settings }: StoredPort): DevicePortAttributes => ({
  device,
  index,
  name: settings?.name ?? "",
  nativeNetworkId: settings?.nativeNetworkId,
  forward: settings?.forward,
  taggedVlanMgmt: settings?.taggedVlanMgmt,
  settingPreference: settings?.settingPreference,
});

export const DevicePortProvider = Provider.effect(
  DevicePort,
  Effect.gen(function* () {
    const router = yield* Router;

    const spec = (props: DevicePortProps) =>
      idByName({ noun: "network", collection: router.networks })(props.network).pipe(
        Effect.map((nativeNetworkId): PortSpec => ({
          name: props.name,
          nativeNetworkId,
          forward: props.forward ?? "all",
          taggedVlanMgmt: props.taggedVlanMgmt ?? "auto",
          settingPreference: props.settingPreference ?? "auto",
        })),
      );

    /** The port; one the router doesn't have fails. */
    const port = (props: DevicePortProps) =>
      router.ports
        .read(props.device, props.index)
        .pipe(
          Effect.filterOrFail(Predicate.isNotUndefined, () =>
            PortNotFound.make({ device: props.device, index: props.index }),
          ),
        );

    return DevicePort.Provider.of({
      list: () => Effect.succeed([]),

      read: Effect.fn(function* ({
        olds,
        output,
      }: {
        olds: DevicePortProps;
        output: DevicePortAttributes | undefined;
      }) {
        // No port has a MAC or a number that isn't one: nothing there (also for a failed deploy's props, so it is
        // recovered and removed). The props wanted are checked by `diff` and `reconcile`.
        const device = Str.toLowerCase(olds.device);
        if (!mac.test(device) || !isPortNumber(olds.index)) return undefined;
        const found = yield* router.ports.read(device, olds.index);
        if (found === undefined) return undefined;
        // Every port is there before the first deploy: taken over only when adopted.
        return output === undefined ? Unowned(attributesOf(found)) : attributesOf(found);
      }),

      diff: Effect.fn(function* ({
        news,
        output,
      }: {
        news: Input<DevicePortProps>;
        output: DevicePortAttributes | undefined;
      }) {
        if (!isResolved(news)) {
          // Another port, or one not known yet, is a replacement whatever else changes: as an update, the port
          // would be written without being taken over. One that turns out to be the same is taken over again.
          if (output === undefined) return undefined;
          const device = Predicate.hasProperty(news, "device") ? news.device : undefined;
          const index = Predicate.hasProperty(news, "index") ? news.index : undefined;
          const same =
            typeof device === "string" &&
            Str.toLowerCase(device) === output.device &&
            index === output.index;
          return same ? undefined : ({ action: "replace" } as const);
        }
        const props = yield* validate(news);
        const found = yield* port(props);
        // Another port: the old one is left as it is, the new one set.
        if (
          output !== undefined &&
          (output.device !== props.device || output.index !== props.index)
        ) {
          return { action: "replace" } as const;
        }
        const wanted = yield* spec(props);
        // The state's settings too: ones changed on the router to what the props say are new to the state.
        return isPort(found.settings, wanted) && output !== undefined && isPort(output, wanted)
          ? ({ action: "noop" } as const)
          : ({ action: "update", stables: ["device", "index"] } as const);
      }),

      reconcile: Effect.fn(function* ({
        news,
        output,
        session,
      }: {
        news: DevicePortProps;
        output: DevicePortAttributes | undefined;
        session: { readonly note: (message: string) => Effect.Effect<void> };
      }) {
        const props = yield* validate(news);
        const found = yield* port(props);
        // Only a port the stack has, or took over (`read`): Alchemy makes some without asking `read` first (a port
        // missing while planning, an id a rename gave up).
        if (
          output === undefined ||
          output.device !== props.device ||
          output.index !== props.index
        ) {
          return yield* PortNotAdopted.make({ device: props.device, index: props.index });
        }
        const wanted = yield* spec(props);
        if (isPort(found.settings, wanted)) return attributesOf(found);
        yield* session.note(`changing port ${props.index} of device ${props.device}`);
        const written = yield* router.ports.write(props.device, props.index, wanted);
        return attributesOf(written);
      }),

      delete: Effect.fn(function* ({
        output,
        session,
      }: {
        output: DevicePortAttributes;
        session: { readonly note: (message: string) => Effect.Effect<void> };
      }) {
        yield* session.note(
          `port ${output.index} of device ${output.device} is no longer managed: its settings stay`,
        );
      }),
    });
  }),
);
