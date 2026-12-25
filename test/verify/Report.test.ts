// How Bun's reports are read (scripts/verify/Report.ts).
import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import * as Report from "../../scripts/verify/Report.ts";

/** Bun 1.5's report of test/a.test.ts, with `testcases` in it. */
const xml = (testcases: string, counts = 'tests="1" skipped="0"') =>
  `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" ${counts} failures="0">
  <testsuite name="test/a.test.ts" file="test/a.test.ts">${testcases}</testsuite>
</testsuites>`;

const read = (text: string) =>
  Effect.runSync(Report.outcome({ file: "test/a.test.ts", xml: text }));

test("a failure has its test, its error and the line it names; a hook is called one", () => {
  const text = xml(`
    <testcase name="passes" line="3" />
    <testcase name="fails" line="5"><failure type="Error" message="1 &lt; 2&#10;really">Error: 1 &lt; 2
      at src/b.ts:9:1
      at test/a.test.ts:7:29</failure></testcase>
    <testcase name="is slow" line="12"><failure type="TimeoutError" message="test timed out" /></testcase>
    <testcase name="(unnamed)"><failure type="Error" message="after broke" /></testcase>`);
  expect(read(text)).toEqual(
    Option.some({
      tests: 1,
      skipped: 0,
      failures: [
        { test: "fails", error: "1 < 2\nreally", line: Option.some("7") },
        { test: "is slow", error: "test timed out", line: Option.some("12") },
        { test: "a hook (beforeAll or afterAll)", error: "after broke", line: Option.none() },
      ],
    }),
  );
});

test("one test alone reads as several do, and a report cut short as none", () => {
  expect(read(xml('<testcase name="passes" line="3" />'))).toEqual(
    Option.some({ tests: 1, skipped: 0, failures: [] }),
  );
  expect(read(Str.slice(0, 60)(xml("")))).toEqual(Option.none());
});

test("what changed since a pass names files that are new, different or no longer reached", () => {
  const before = { same: "1", edited: "1", gone: "1" };
  expect(Report.changed({ before, now: { same: "1", edited: "2", added: "1" } })).toEqual([
    "edited",
    "added",
    "gone (no longer reached)",
  ]);
});
