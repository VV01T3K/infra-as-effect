// The stack Bucket.test.ts deploys with the alchemy CLI: one note per name in FIXTURE_NOTES, the first carrying
// FIXTURE_SECRET as a secret, kept in the store STATE_STORE names (`bucket` or `local`). With FIXTURE_HOLD set, a
// note's deploy writes `$FIXTURE_HOLD.waiting` and waits for `$FIXTURE_HOLD.go`: a deploy caught mid-run.
import * as Alchemy from "alchemy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Str from "effect/String";
import * as State from "../../../src/State/index.ts";

interface NoteProps {
  text: string;
  secret?: Redacted.Redacted;
}

interface NoteAttributes {
  text: string;
  secret?: Redacted.Redacted;
}

interface Note extends Resource<"Fixture.Note", NoteProps, NoteAttributes, never, Providers> {}

const Note = Resource<Note>("Fixture.Note");

/** Holds the deploy while `$FIXTURE_HOLD.go` does not exist. */
const hold = Effect.gen(function* () {
  const path = yield* Config.option(Config.String("FIXTURE_HOLD"));
  if (Option.isNone(path)) return;
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(`${path.value}.waiting`, "");
  yield* fs
    .exists(`${path.value}.go`)
    .pipe(Effect.repeat({ until: (go) => go, schedule: Schedule.spaced("100 millis") }));
});

const NoteProvider = Provider.succeed(Note, {
  reconcile: ({ news }) => hold.pipe(Effect.orDie, Effect.as({ ...news })),
  delete: () => Effect.void,
  read: ({ output }) => Effect.succeed(output),
  list: () => Effect.succeed([]),
});

class Providers extends Provider.ProviderCollection<Providers>()("Fixture") {}

const providers = Layer.effect(Providers, Provider.collection([Note])).pipe(
  Layer.provide(NoteProvider),
);

const env = (name: string) => Bun.env[name] ?? "";

export default Alchemy.Stack(
  env("FIXTURE_STACK"),
  { providers, state: env("STATE_STORE") === "local" ? State.local : State.bucket },
  Effect.gen(function* () {
    const names = Str.split(",")(env("FIXTURE_NOTES"));
    const secret = env("FIXTURE_SECRET");
    const notes = yield* Effect.forEach(
      names,
      (name, i) =>
        Note(name, {
          text: name,
          ...(i === 0 && secret !== "" ? { secret: Redacted.make(secret) } : {}),
        }),
      { concurrency: 1 },
    );
    return { notes: Arr.map(notes, (note) => note.text) };
  }),
);
