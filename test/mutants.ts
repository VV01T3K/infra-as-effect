// Faults the tests must catch: each is a change to `src/` that would make the lab unsafe or lose data, and the test
// that has to fail over it. `bun run mutants` makes each change in a sandbox, never in the checkout, and runs that test:
// one that still passes proves nothing about what its name says. A guard worth a test is worth a line,
// in the file of its area in test/mutants/: agents that add some at once then don't touch the same lines.

import { data } from "./mutants/data.ts";
import { guests } from "./mutants/guests.ts";
import { logins } from "./mutants/logins.ts";
import { proxy } from "./mutants/proxy.ts";

export interface Mutant {
  /** The fault, as a statement. */
  readonly fault: string;
  /** The file, and the one place in it: `find` occurs exactly once. */
  readonly file: string;
  readonly find: string;
  readonly replace: string;
  /** The test file, and the name (or a part only it has) of the test that must fail. */
  readonly test: string;
  readonly caughtBy: string;
}

export const mutants: ReadonlyArray<Mutant> = [...logins, ...proxy, ...data, ...guests];
