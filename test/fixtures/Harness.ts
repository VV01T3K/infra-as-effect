/* oxlint-disable effecttsgo/any-unknown-in-error-context -- a test may fail with anything, as Alchemy types it. */
// Alchemy's test harness (@alchemy.run/test/Bun) with one time limit for every test and hook. A limit is there to end a
// hang: a short one only makes a loaded computer fail correct code.
// oxlint-disable-next-line no-restricted-imports -- this is the one place that sets its limit
import * as Bun from "@alchemy.run/test/Bun";
import * as Core from "@alchemy.run/test/Core";
import * as Effect from "effect/Effect";

export type ScratchStack = Bun.ScratchStack;

/** For every test and hook, in milliseconds: many times the slowest good run. */
const bounded = { timeout: 900_000 } as const;
export const limit = bounded.timeout;

/** For a hook that may have to install Proxmox VE first (`Check.stage`). */
export const installs = { timeout: 1_800_000 } as const;

type Options = typeof installs;

export interface Harness extends Pick<Bun.TestApi, "deploy" | "destroy"> {
  readonly test: {
    (name: string, effect: Bun.TestEffect<void>, options?: Options): void;
    readonly provider: (
      name: string,
      body: Parameters<Bun.TestApi["test"]["provider"]>[1],
      options?: Options,
    ) => void;
  };
  readonly beforeAll: <A>(effect: Bun.TestEffect<A>, options?: Options) => Effect.Effect<A>;
  readonly afterAll: (effect: Bun.TestEffect<unknown>) => void;
}

export const make = <ROut>(options: Bun.MakeOptions<ROut>): Harness => {
  const { test, beforeAll, afterAll, deploy } = Bun.make(options);
  return {
    test: Object.assign(
      (name: string, effect: Bun.TestEffect<void>, own: Options | typeof bounded = bounded) => {
        test(name, effect, own);
      },
      {
        provider: (
          name: string,
          body: Parameters<typeof test.provider>[1],
          own: Options | typeof bounded = bounded,
        ) => {
          test.provider(name, body, own);
        },
      },
    ),
    beforeAll: (effect, own: Options | typeof bounded = bounded) => beforeAll(effect, own),
    afterAll: (effect) => {
      afterAll(effect, bounded);
    },
    deploy,
    // Alchemy's own also closes the scope `beforeAll` made the file's fixtures in, so a test after it had none.
    destroy: (stack, callOptions) =>
      Effect.scope.pipe(
        Effect.flatMap((scope) => Core.destroy(options, stack, { ...callOptions, scope })),
        Effect.scoped,
      ),
  };
};
