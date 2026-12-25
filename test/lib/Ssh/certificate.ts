import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Str from "effect/String";
import * as Process from "../../../src/lib/Process.ts";

const fields =
  /Valid: from (\S+) to (\S+)\s+Principals:([^]*)Critical Options:([^]*)Extensions:([^]*)/;

const lines = (block: string) =>
  Arr.filter(Arr.map(Str.split(block, "\n"), Str.trim), Str.isNonEmpty);

/** What an SSH certificate allows, as `ssh-keygen` reads it. */
export const describe = Effect.fnUntraced(function* (certificate: string) {
  const text = yield* Process.run("ssh-keygen", ["-L", "-f", "-"], { stdin: `${certificate}\n` });
  const [, from = "", to = "", principals = "", options = "", extensions = ""] =
    fields.exec(text) ?? [];
  return {
    /** From its first second to its last. */
    seconds: (Date.parse(to) - Date.parse(from)) / 1000,
    principals: lines(principals),
    /** Critical options and extensions; `(none)` for none. */
    options: lines(options),
    extensions: lines(extensions),
  };
});
