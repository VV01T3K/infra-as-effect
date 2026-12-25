// Where a component's secrets must not be: in what Docker keeps of its containers, and in Alchemy's state.
import { State } from "alchemy/State";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Dev from "./DevGuests.ts";
import type { ScratchStack } from "./Harness.ts";

/**
 * Where one of `secrets` (by name, each on one line) can be read: `docker inspect` and `docker logs` of the guest's
 * containers, and the state's rows, which seal only what is Redacted.
 */
export const leaks = Effect.fn("Secrets.leaks")(function* (options: {
  readonly guest: Dev.Guest;
  readonly stack: Pick<ScratchStack, "name" | "stage" | "state">;
  readonly secrets: Readonly<Record<string, Redacted.Redacted>>;
}) {
  const { guest, stack, secrets } = options;
  const names = yield* Dev.inGuest(guest, "docker ps --all --format '{{.Names}}'");
  const containers = yield* Effect.forEach(
    Arr.filter(Str.split(names, "\n"), Str.isNonEmpty),
    (name) =>
      Dev.inGuest(guest, `docker inspect ${name} && docker logs ${name} 2>&1`).pipe(
        Effect.map((text) => [`container ${name}`, text] as const),
      ),
    { concurrency: 1 },
  );
  const rows = yield* Effect.gen(function* () {
    const context = yield* Layer.build(stack.state);
    const store = yield* Context.get(context, State);
    const at = { stack: stack.name, stage: stack.stage };
    const fqns = yield* store.list(at);
    return yield* Effect.forEach(
      fqns,
      // A Redacted value is written as "<redacted>".
      (fqn) =>
        store.get({ ...at, fqn }).pipe(
          Effect.flatMap(Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))),
          Effect.map((text) => [`state of ${fqn}`, text] as const),
        ),
      { concurrency: 1 },
    );
  }).pipe(Effect.scoped);
  return Arr.flatMap(Record.toEntries(secrets), ([secret, value]) =>
    Arr.flatMap([...containers, ...rows], ([place, text]) =>
      Str.includes(Redacted.value(value))(text) ? [`${secret} in ${place}`] : [],
    ),
  );
});
