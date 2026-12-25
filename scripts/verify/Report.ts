// What a failed test file says: which test or hook, its first error, what changed since the file last passed, and what
// its containers and the computer were doing meanwhile.
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import type { Files } from "./Inputs.ts";

class ReportError extends Schema.TaggedError<ReportError, { readonly brand: unique symbol }>()(
  "ReportError",
  { cause: Schema.Defect() },
) {}

/** Bun's XML parser gives a lone element as itself, several as an array. */
const Many = <A, I>(item: Schema.Codec<A, I>) =>
  Schema.optional(Schema.Union([Schema.Array(item), item]));

const many = <A>(items: ReadonlyArray<A> | A | undefined): ReadonlyArray<A> =>
  items === undefined ? [] : Arr.ensure(items);

const Case = Schema.Struct({
  "@name": Schema.String,
  "@line": Schema.optional(Schema.String),
  failure: Many(
    Schema.Struct({
      "@message": Schema.optional(Schema.String),
      "#text": Schema.optional(Schema.String),
    }),
  ),
});

/** Bun's JUnit report of one test file, with its `describe` blocks flat. */
const Junit = Schema.Struct({
  testsuites: Schema.Struct({
    "@tests": Schema.FiniteFromString,
    "@skipped": Schema.FiniteFromString,
    testsuite: Schema.optional(Schema.Struct({ testcase: Many(Case) })),
  }),
});

export interface Failure {
  /** The test, or that it is a hook: Bun's report has no name for one. */
  readonly test: string;
  readonly error: string;
  /** The line of the test file the error names, or else the test's own. */
  readonly line: Option.Option<string>;
}

export interface Outcome {
  readonly tests: number;
  readonly skipped: number;
  readonly failures: ReadonlyArray<Failure>;
}

/** Reads the JUnit report `xml` of `file`. */
export const outcome = ({ file, xml }: { readonly file: string; readonly xml: string }) =>
  Effect.try({
    try: () => Bun.XML.parse(xml),
    catch: (cause) => ReportError.make({ cause }),
  }).pipe(
    Effect.flatMap((parsed) => Schema.decodeUnknownEffect(Junit)(parsed)),
    Effect.map(({ testsuites }): Outcome => ({
      tests: testsuites["@tests"],
      skipped: testsuites["@skipped"],
      failures: Arr.flatMap(many(testsuites.testsuite?.testcase), (test) =>
        Arr.map(many(test.failure), (failure) => {
          const text = failure["#text"] ?? "";
          const at = new RegExp(`${RegExp.escape(file)}:(\\d+)`).exec(text);
          return {
            test: test["@name"] === "(unnamed)" ? "a hook (beforeAll or afterAll)" : test["@name"],
            error: Str.trim(failure["@message"] ?? text),
            line: Option.fromUndefinedOr(at?.[1] ?? test["@line"]),
          };
        }),
      ),
    })),
    Effect.option,
  );

/** What differs between the inputs of a file's last pass and now. */
export const changed = ({
  before,
  now,
}: {
  readonly before: Files;
  readonly now: Files;
}): ReadonlyArray<string> => [
  ...Arr.filter(Record.keys(now), (file) => before[file] !== now[file]),
  ...Arr.map(
    Arr.filter(Record.keys(before), (file) => now[file] === undefined),
    (file) => `${file} (no longer reached)`,
  ),
];

/** The first `lines` lines of a text, indented, saying how many are left out. */
export const excerpt = (lines: number) => (text: string) => {
  const all = Str.split(text, "\n");
  const rest = all.length - lines;
  const shown = Arr.map(Arr.take(all, lines), (line) => `    ${Str.slice(0, 400)(line)}`);
  return Arr.join(rest > 0 ? [...shown, `    … ${rest} more lines`] : shown, "\n");
};
