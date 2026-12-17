// Brings up check stages in parallel, round after round, and counts those that fail: a resume that fails only under
// load shows here, not in one test run. Each stage is removed before the next round. Stages past this computer's
// cap (`Check.stage`: a quarter of its CPUs, counting other runs' stages) wait for a slot.
//   bun scripts/check-stress.ts [parallel=4] [rounds=5]
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Arr from "effect/Array";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Num from "effect/Number";
import * as Check from "../test/fixtures/ProxmoxVe.ts";

const [parallel = 4, rounds = 5] = Arr.map(process.argv.slice(2), Number);

const round = (index: number) =>
  Effect.forEach(
    Arr.range(1, parallel),
    (slot) => Check.stage(`check-stress-${slot}`).pipe(Effect.scoped, Effect.result),
    { concurrency: "unbounded" },
  ).pipe(
    Effect.map(Arr.getFailures),
    Effect.tap((failures) =>
      Effect.forEach(failures, (error) => Console.log(`round ${index}:`, error), {
        concurrency: 1,
      }),
    ),
    Effect.map((failures) => failures.length),
  );

const program = Effect.forEach(Arr.range(1, rounds), round, { concurrency: 1 }).pipe(
  Effect.flatMap((failed) =>
    Console.log(`${Num.sumAll(failed)} of ${parallel * rounds} stages failed`),
  ),
  Effect.provide([BunServices.layer, FetchHttpClient.layer]),
);

await Effect.runPromise(program);
