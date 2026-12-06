// The in-memory router with calls on chosen kinds refused, as the real router refuses a key without the permission.
// Both the local providers and the HTTPS stub (a 403) see the refusal.
import { Fake } from "../../../src/providers/UniFi/index.ts";

export interface RefusingRouter extends Fake.FakeRouter {
  /** From now on every call on `kind` is refused, reads included. */
  readonly deny: (kind: Fake.Kind) => void;
  readonly allow: (kind: Fake.Kind) => void;
}

export const make = (router: Fake.FakeRouter = Fake.make()): RefusingRouter => {
  const denied = new Set<Fake.Kind>();
  const guard = <Spec>(kind: Fake.Kind, table: Fake.Table<Spec>): Fake.Table<Spec> => {
    const refused = <A>(call: () => Fake.Outcome<A>): Fake.Outcome<A> =>
      denied.has(kind)
        ? { ok: false, refusal: { status: "Forbidden", message: `the key may not use ${kind}` } }
        : call();
    return {
      list: () => refused(() => table.list()),
      create: (spec) => refused(() => table.create(spec)),
      update: (id, spec) => refused(() => table.update(id, spec)),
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
  };
};
