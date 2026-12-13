// The in-memory router with calls on chosen kinds refused, as the real router refuses a key without the permission,
// and changes made between two calls, as a router changes while a deploy runs. Both the local providers and the
// HTTPS stub (a 403) see them.
import { Fake } from "../../../src/providers/UniFi/index.ts";

export interface RefusingRouter extends Fake.FakeRouter {
  /** From now on every call on `kind` is refused, reads included. */
  readonly deny: (kind: Fake.Kind) => void;
  readonly allow: (kind: Fake.Kind) => void;
  /** Runs `then` once, right after the next successful update on `kind`. */
  readonly afterUpdate: (kind: Fake.Kind, then: () => void) => void;
}

export const make = (router: Fake.FakeRouter = Fake.make()): RefusingRouter => {
  const denied = new Set<Fake.Kind>();
  const hooks = new Map<Fake.Kind, () => void>();
  const guard = <Spec>(kind: Fake.Kind, table: Fake.Table<Spec>): Fake.Table<Spec> => {
    const refused = <A>(call: () => Fake.Outcome<A>): Fake.Outcome<A> =>
      denied.has(kind)
        ? { ok: false, refusal: { status: "Forbidden", message: `the key may not use ${kind}` } }
        : call();
    const hooked = <A>(outcome: Fake.Outcome<A>): Fake.Outcome<A> => {
      const then = hooks.get(kind);
      if (outcome.ok && then !== undefined) {
        hooks.delete(kind);
        then();
      }
      return outcome;
    };
    return {
      list: () => refused(() => table.list()),
      create: (spec) => refused(() => table.create(spec)),
      update: (id, spec) => hooked(refused(() => table.update(id, spec))),
      remove: (id) => refused(() => table.remove(id)),
    };
  };
  return {
    networks: guard("networks", router.networks),
    zones: guard("zones", router.zones),
    policies: guard("policies", router.policies),
    clients: guard("clients", router.clients),
    deny: (kind) => {
      denied.add(kind);
    },
    allow: (kind) => {
      denied.delete(kind);
    },
    afterUpdate: (kind, then) => {
      hooks.set(kind, then);
    },
  };
};
