import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  RouterConflict,
  type RouterError,
  RouterForbidden,
  RouterRequestFailed,
} from "./Errors.ts";
import type { Devices, FakeRouter, Kind, Outcome, Table } from "./Fake.ts";
import { type Collection, type Ports, Router } from "./Router.ts";

/** The in-memory router the local providers use. Tests make one with `Fake.make()` and keep it to look inside. */
export class LocalRouterOptions extends Context.Service<
  LocalRouterOptions,
  { readonly router: FakeRouter }
>()("infra-as-effect/providers/UniFi/Local/LocalRouterOptions") {}

const settle = <A>(operation: string, outcome: Outcome<A>): Effect.Effect<A, RouterError> => {
  if (outcome.ok) return Effect.succeed(outcome.value);
  const { status, message: reason } = outcome.refusal;
  return Effect.fail(
    status === "Forbidden"
      ? RouterForbidden.make({ operation, reason })
      : status === "Conflict"
        ? RouterConflict.make({ operation, reason })
        : RouterRequestFailed.make({ operation, reason }),
  );
};

const collection = <Spec>(
  kind: Kind,
  table: Table<Spec>,
  nameOf: (spec: Spec) => string,
): Collection<Spec> => ({
  list: Effect.suspend(() => settle(`listing the ${kind}`, table.list())),
  create: (spec) =>
    Effect.suspend(() => settle(`creating ${kind} ${nameOf(spec)}`, table.create(spec))),
  update: (id, spec) =>
    Effect.suspend(() => settle(`changing ${kind} ${nameOf(spec)}`, table.update(id, spec))),
  remove: (id) =>
    Effect.suspend(() => {
      const outcome = table.remove(id);
      // Gone already: what a delete wants.
      if (!outcome.ok && outcome.refusal.status === "NotFound") return Effect.void;
      return settle(`deleting ${kind} ${id}`, outcome);
    }),
});

const ports = (devices: Devices): Ports => {
  /** The device, or `undefined` when the router manages none with that MAC. */
  const device = (operation: string, mac: string) =>
    Effect.suspend(() => {
      const outcome = devices.get(mac);
      return !outcome.ok && outcome.refusal.status === "NotFound"
        ? Effect.undefined
        : settle(operation, outcome);
    });
  return {
    read: (mac, index) =>
      device(`reading device ${mac}`, mac).pipe(
        Effect.map((found) =>
          found === undefined || index < 1 || index > found.ports
            ? undefined
            : { device: found.mac, index, settings: found.overrides.get(index) },
        ),
      ),
    write: (mac, index, spec) =>
      Effect.gen(function* () {
        const operation = `changing port ${index} of device ${mac}`;
        const found = yield* device(operation, mac);
        if (found === undefined) {
          return yield* RouterRequestFailed.make({ operation, reason: "api.err.UnknownDevice" });
        }
        const overrides = new Map(found.overrides);
        overrides.set(index, { ...overrides.get(index), ...spec });
        const written = yield* Effect.suspend(() =>
          settle(operation, devices.setOverrides(mac, overrides)),
        );
        return { device: written.mac, index, settings: written.overrides.get(index) };
      }),
  };
};

const byName = (spec: { readonly name: string }) => spec.name;

export const LocalRouter: Layer.Layer<Router, never, LocalRouterOptions> = Layer.effect(
  Router,
  Effect.gen(function* () {
    const { router } = yield* LocalRouterOptions;
    return Router.of({
      networks: collection("networks", router.networks, byName),
      zones: collection("zones", router.zones, byName),
      policies: collection("policies", router.policies, byName),
      clients: collection("clients", router.clients, (spec) => spec.mac),
      ports: ports(router.devices),
    });
  }),
);
