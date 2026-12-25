# Verification

`bun run check` is format, types, lint and `bun run verify`, which runs the tests. This is how to read a red run, and what
a green one stands on.

## What a pass means

`bun run verify` runs a test file only if one of its inputs changed since it last passed: the file, everything it
imports or names with `new URL("…", import.meta.url)`, `images/`, the installed packages, the runner, Bun, the kernel,
Docker and ssh. A pass stands for 7 days, so what the tests take from the internet is looked at weekly at least. `--all` runs
everything.

Each file runs in a sandbox (bubblewrap) that shows it only those inputs, as they were when the run began: edit on
meanwhile. A test that reads a file it doesn't name fails with "no such file". To give it the file, name it as above.
Docker doesn't live in the sandbox: a container that mounts a file of the checkout gets the live one, and no pass knows
of it. So copy such a file to `IAE_LANE_STATE` first. Don't install packages while tests run.

A file has to pass every time it runs: one failure, also one of `--times`, takes back its pass.

| Exit code | Meaning                                                                                     |
| --------- | ------------------------------------------------------------------------------------------- |
| 0         | Every file passed, now or before with the same inputs                                       |
| 1         | A test failed, or left something on Docker's engine                                         |
| 2         | Not tested: this computer or checkout can't (Docker, `/dev/kvm`, routes). The line says why |

## A red run

The report names the first failure and its line, what changed since the file last passed, the containers that ended
meanwhile, the computer's load and memory, and the logs. Then:

| It says                                | It is                                                                             |
| -------------------------------------- | --------------------------------------------------------------------------------- |
| `fails again … in the same way`          | The change under "changed since it passed"                                        |
| `NOT DETERMINISTIC`                    | A test or code that depends on time, load or order. It stays red: fix that cause  |
| `ORDER: …`                             | A test that needs what another did before it, or is hurt by it                    |
| `left behind: …`                       | The code or the fixture doesn't remove what it made                               |
| `kernel: … Out of memory`              | The computer, not the code                                                        |

To make it happen again:

```sh
bun run verify --times 10 Technitium            # how often it fails
bun run verify --times 10 --loaded Technitium   # with every CPU busy, as in a full check
bun run verify --seed 123 Technitium            # its tests in the order the report names
bun run verify --keep Technitium                # leaves the containers up to look at
bun test test/Dns/Technitium.test.ts -t "name"  # one test, without the sandbox
```

A failure that needed something to happen at the wrong moment gets a test that makes it happen (a server that answers
late, a held lock), not one that hopes for it.

## Whether the tests catch anything

`test/mutants/` lists faults: one-line changes to `src/` that would make the lab unsafe or lose data, each with the
test that must fail over it. `bun run mutants` makes each in a sandbox and runs that test. A guard for security or data
gets a line there; `SURVIVED` means its test proves nothing.

## Writing a test

- Wait for what the test needs ("answers a query") with `eventually` (`test/fixtures/Docker.ts`), not for a time or for
  "started". Name the container that has to answer: when it ends, so does the wait.
- Every test and hook has one limit, 15 minutes (`test/fixtures/Harness.ts`). It only ends a hang. How long something
  took is no result. A file that hangs outside its tests is stopped after 40 minutes.
- A file's tests run shuffled: in the same order for the same inputs, in another with each change and each time of
  `--times`. So each makes what it needs itself or in `beforeAll`, and what has to happen in sequence is one test.
- Guests install from the package mirror (`images/check-pkg-mirror`), which answers from its cache when the internet is
  gone. After one run online the full check needs none; only `lab:check` does, for Tailscale's packages.
- Names come from the run's lane (`test/fixtures/Stack.ts`): two runs never share a container, network or volume.
- `scripts/verify/` is the runner, `test/verify/` its own tests.
