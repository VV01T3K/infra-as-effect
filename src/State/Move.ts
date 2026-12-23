import { postgresState } from "@alchemy.run/sql/PostgresState";
import { AlchemyContext } from "alchemy/AlchemyContext";
import { localState, State } from "alchemy/State";
import { passphraseEncryption } from "alchemy/State/PassphraseEncryption";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";

/**
 * Moves every stack's `stage` from local state in `dotAlchemy` to the database at `url`, both sealed with `passphrase`:
 * copied whole over what the database has of it, then removed here. One that stopped is run again: what is still here
 * wasn't moved. Returns the stacks moved.
 */
export const moveFromLocal = Effect.fn("State.moveFromLocal")(function* (options: {
  readonly dotAlchemy: string;
  readonly url: Redacted.Redacted;
  readonly passphrase: Redacted.Redacted;
  readonly stage: string;
}) {
  const { dotAlchemy, url, passphrase, stage } = options;
  const sealed = passphraseEncryption({ passphrase });
  const here = Layer.succeed(AlchemyContext, {
    dotAlchemy,
    updateStateStore: false,
    dev: false,
    adopt: false,
  });
  const local = yield* Layer.build(localState().pipe(Layer.provide([sealed, here])));
  const remote = yield* Layer.build(postgresState({ url }).pipe(Layer.provide(sealed)));
  const from = yield* Context.get(local, State);
  const to = yield* Context.get(remote, State);

  const move = Effect.fnUntraced(function* (stack: string) {
    const stages = yield* from.listStages(stack);
    if (!Arr.contains(stages, stage)) return [];
    const at = { stack, stage };
    yield* to.deleteStack(at);
    const names = yield* from.list(at);
    yield* Effect.forEach(
      names,
      (fqn) =>
        from.get({ ...at, fqn }).pipe(
          Effect.flatMap(Effect.fromNullishOr),
          Effect.flatMap((value) => to.set({ ...at, fqn, value })),
        ),
      { concurrency: 1, discard: true },
    );
    const output = yield* from.getOutput(at);
    if (output !== undefined) yield* to.setOutput({ ...at, value: output });
    yield* from.deleteStack(at);
    return [stack];
  });
  const stacks = yield* from.listStacks();
  const moved = yield* Effect.forEach(stacks, move, { concurrency: 1 });
  return Arr.flatten(moved);
}, Effect.scoped);
