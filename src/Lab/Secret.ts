import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { OpenBaoClient } from "../providers/OpenBao/Client.ts";
import { mounts } from "./Access.ts";

/** A secret a stack can't make itself isn't in OpenBao. */
export class SecretMissing extends Schema.TaggedError<
  SecretMissing,
  { readonly brand: unique symbol }
>()("SecretMissing", { path: Schema.String, keys: Schema.Array(Schema.String) }) {
  override get message() {
    return `OpenBao's ${mounts.kv}/${this.path} has no ${Arr.join(this.keys, ", ")}: put it there first`;
  }
}

const Stored = Schema.Struct({ data: Schema.Record(Schema.String, Schema.String) });

/** The values of `keys` in OpenBao's secret `path`, as they are now; fails naming what isn't there. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- two values naming one thing, neither piped.
export const readSecret = <const Key extends string>(path: string, keys: ReadonlyArray<Key>) =>
  Effect.gen(function* () {
    const bao = yield* OpenBaoClient;
    const stored = yield* bao.read(`${mounts.kv}/data/${path}`, `reading ${path}`, Stored);
    const data = stored?.data ?? {};
    const missing = Arr.filter(keys, (key) => (data[key] ?? "") === "");
    if (Arr.isArrayNonEmpty(missing)) {
      return yield* SecretMissing.make({ path, keys: missing });
    }
    return (key: Key) => Redacted.make(data[key] ?? "");
  });
