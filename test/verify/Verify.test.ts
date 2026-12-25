// `bun run verify` as a whole, in a checkout of its own with small test files: what it runs, what it skips, and that
// it can't be fooled into a pass.
import { expect } from "bun:test";
import { fileURLToPath } from "node:url";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Record from "effect/Record";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import * as Process from "../../src/lib/Process.ts";
import { alpineImage, imageRef } from "../fixtures/Docker.ts";
import * as Test from "../fixtures/Harness.ts";

const { test } = Test.make({ providers: Layer.empty });

const script = fileURLToPath(new URL("../../scripts/verify.ts", import.meta.url));

/** A checkout with `files`, and `verify` in it with a home of its own, so with no pass on record. */
const checkout = Effect.fnUntraced(function* (files: Readonly<Record<string, string>>) {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "iae-verify-home-" });
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "iae-verify-checkout-" });
  const write = (file: string, content: string) => fs.writeFileString(`${root}/${file}`, content);
  yield* Process.run("git", ["init", "--quiet", root]);
  yield* fs.makeDirectory(`${root}/node_modules`);
  yield* fs.makeDirectory(`${root}/test`);
  yield* fs.makeDirectory(`${root}/scripts`);
  yield* write(".gitignore", "node_modules\n.alchemy\n");
  yield* Effect.forEach(Record.toEntries(files), ([file, content]) => write(file, content), {
    concurrency: "unbounded",
  });
  const verify = (...args: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const child = yield* ChildProcess.make(process.execPath, [script, ...args], {
        cwd: root,
        env: { HOME: home, IAE_TEST_SECRET: "a login" },
        extendEnv: true,
      });
      const [output, exitCode] = yield* Effect.all(
        [child.all.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
        { concurrency: "unbounded" },
      );
      return { output, exitCode: Number(exitCode) };
    }).pipe(Effect.scoped);
  return { home, root, write, verify };
});

const passing = 'import { test } from "bun:test";\ntest("passes", () => {});\n';

test(
  "a file that passed runs again only once something it reaches changes",
  Effect.gen(function* () {
    const { write, verify } = yield* checkout({
      "test/one.test.ts": `import { one } from "./one.ts";\nimport { expect, test } from "bun:test";\ntest("is one", () => { expect(one).toBe(1); });\n`,
      "test/one.ts": "export const one = 1;\n",
      "test/two.test.ts": passing,
    });
    const first = yield* verify();
    expect(first.output).toContain("2 test files: 0 passed before with the same inputs, 2 to run");
    expect(first.exitCode).toBe(0);

    const second = yield* verify();
    expect(second.output).toContain("2 passed before with the same inputs, 0 to run");
    expect(second.exitCode).toBe(0);

    yield* write("test/one.ts", "export const one = 2;\n");
    const third = yield* verify();
    expect(third.output).toContain("1 passed before with the same inputs, 1 to run");
    expect(third.output).toContain("FAILED test/one.test.ts");
    expect(third.output).toContain("is one  test/one.test.ts:3");
    expect(third.output).toMatch(/changed since it passed on [^:]+:\d\d: test\/one\.ts\n/);
    expect(third.output).toContain("test/one.test.ts fails again when run alone, in the same way");
    expect(third.exitCode).toBe(1);

    // A failure is no pass: it runs, and fails, again.
    expect((yield* verify()).exitCode).toBe(1);

    yield* write("test/one.ts", "export const one = 1;\n");
    expect((yield* verify()).output).toContain("2 passed before with the same inputs, 0 to run");

    // Another runner may judge otherwise.
    yield* write("scripts/verify.ts", "");
    expect((yield* verify()).output).toContain("0 passed before with the same inputs, 2 to run");
  }).pipe(Effect.scoped),
);

test(
  "what passes only sometimes is red, and named so",
  Effect.gen(function* () {
    const { verify } = yield* checkout({
      // Fails the first time on this computer, passes from then on.
      "test/flaky.test.ts": `import { existsSync, writeFileSync } from "node:fs";
import { expect, test } from "bun:test";
test("passes the second time", () => {
  const file = process.env.HOME + "/.cache/infra-as-effect/locks/seen";
  const seen = existsSync(file);
  writeFileSync(file, "");
  expect(seen).toBe(true);
});
`,
    });
    const { output, exitCode } = yield* verify();
    expect(output).toContain("NOT DETERMINISTIC: test/flaky.test.ts");
    expect(output).toContain("0 of 1 passed");
    expect(exitCode).toBe(1);
  }).pipe(Effect.scoped),
);

test(
  "a pass is taken back by a failure with the same inputs, and none is recorded beside one",
  Effect.gen(function* () {
    const { home, verify } = yield* checkout({
      // Fails from the second time on while there is a file `sometimes`.
      "test/flaky.test.ts": `import { existsSync, writeFileSync } from "node:fs";
import { expect, test } from "bun:test";
test("passes the first time", () => {
  const locks = process.env.HOME + "/.cache/infra-as-effect/locks";
  const seen = existsSync(locks + "/seen");
  writeFileSync(locks + "/seen", "");
  expect(seen && existsSync(locks + "/sometimes")).toBe(false);
});
`,
    });
    const fs = yield* FileSystem.FileSystem;
    const locks = `${home}/.cache/infra-as-effect/locks`;
    expect((yield* verify()).exitCode).toBe(0);
    expect((yield* verify()).output).toContain("1 passed before with the same inputs");

    yield* fs.writeFileString(`${locks}/sometimes`, "");
    expect((yield* verify("--all")).output).toContain("NOT DETERMINISTIC");
    const after = yield* verify();
    expect(after.output).toContain("0 passed before with the same inputs, 1 to run");
    expect(after.output).toContain("NOT DETERMINISTIC: the same inputs passed on ");

    yield* fs.remove(`${locks}/seen`);
    const often = yield* verify("--times", "3");
    expect(often.output).toContain("1 of 3 passed");
    expect((yield* verify()).output).toContain("0 passed before with the same inputs, 1 to run");
  }).pipe(Effect.scoped),
);

test(
  "what runs is the checkout as it was when the run began, whatever is edited meanwhile",
  Effect.gen(function* () {
    const { home, write, verify } = yield* checkout({
      "test/named.txt": "before",
      "test/reads.test.ts": `import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { expect, test } from "bun:test";
test("reads", async () => {
  const locks = process.env.HOME + "/.cache/infra-as-effect/locks";
  writeFileSync(locks + "/started", "");
  while (!existsSync(locks + "/edited")) await Bun.sleep(20);
  expect(readFileSync(new URL("./named.txt", import.meta.url), "utf8")).toBe("before");
});
`,
    });
    const fs = yield* FileSystem.FileSystem;
    const locks = `${home}/.cache/infra-as-effect/locks`;
    const edit = Effect.gen(function* () {
      yield* fs
        .exists(`${locks}/started`)
        .pipe(Effect.repeat({ until: (is) => is, schedule: Schedule.spaced("50 millis") }));
      yield* write("test/named.txt", "after");
      yield* fs.writeFileString(`${locks}/edited`, "");
    });
    const [{ exitCode }] = yield* Effect.all([verify(), edit], { concurrency: "unbounded" });
    expect(exitCode).toBe(0);
    // And that pass is one of what ran, not of the edit.
    const after = yield* verify();
    expect(after.output).toContain("0 passed before with the same inputs, 1 to run");
    expect(after.exitCode).toBe(1);
  }).pipe(Effect.scoped),
);

test(
  "another checkout inside this one, and a link to a directory, are no inputs",
  Effect.gen(function* () {
    const { root, verify } = yield* checkout({ "test/one.test.ts": passing });
    const fs = yield* FileSystem.FileSystem;
    yield* Process.run("git", ["init", "--quiet", `${root}/worktree`]);
    yield* fs.symlink("test", `${root}/link`);
    const { output, exitCode } = yield* verify();
    expect(output).toContain("1 of 1 passed");
    expect(exitCode).toBe(0);
  }).pipe(Effect.scoped),
);

test(
  "a test sees its inputs and nothing else: no other file, home, login or name of the lab's",
  Effect.gen(function* () {
    const { home, write, verify } = yield* checkout({
      "test/hidden.txt": "not named by the test in a way that shows",
      "test/named.txt": "named",
      "test/sees.test.ts": `import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { expect, test } from "bun:test";
test("sees", () => {
  expect(readFileSync(new URL("./named.txt", import.meta.url), "utf8")).toBe("named");
  expect(readdirSync("test").toSorted()).toEqual(["named.txt", "sees.test.ts"]);
  expect(existsSync(".git")).toBe(false);
  expect(existsSync(process.env.HOME + "/.ssh")).toBe(false);
  expect(readdirSync("/run").toSorted()).toEqual(["docker.sock", "systemd"]);
  expect(Object.keys(process.env)).not.toContain("IAE_TEST_SECRET");
  expect(Object.keys(process.env)).not.toContain("SSH_AUTH_SOCK");
  expect(readFileSync("/etc/resolv.conf", "utf8")).toMatch(/^search \\.$/m);
  expect(() => writeFileSync("test/named.txt", "")).toThrow();
  expect(() => writeFileSync("/etc/made", "")).toThrow();
});
`,
    });
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(`${home}/.ssh`);
    const seen = yield* verify();
    expect(seen.output).toContain("1 of 1 passed");

    // So a file a test reads unseen can't leave an old pass standing: the test fails.
    yield* write(
      "test/reads.test.ts",
      `import { readFileSync } from "node:fs";\nimport { test } from "bun:test";\ntest("reads", () => { readFileSync(["test", "hidden.txt"].join("/")); });\n`,
    );
    const reads = yield* verify("reads");
    expect(reads.output).toContain("ENOENT");
    expect(reads.exitCode).toBe(1);
  }).pipe(Effect.scoped),
);

test(
  "a file whose tests are all skipped, that has none, or that runs only some, is no pass",
  Effect.gen(function* () {
    const { verify } = yield* checkout({
      "test/skipped.test.ts": 'import { test } from "bun:test";\ntest.skip("later", () => {});\n',
      "test/empty.test.ts": "export {};\n",
      "test/only.test.ts":
        'import { test } from "bun:test";\ntest("fails", () => { throw new Error("no"); });\ntest.only("passes", () => {});\n',
    });
    const { output, exitCode } = yield* verify();
    expect(output).toContain("0 of 3 passed");
    expect(exitCode).toBe(1);
    expect((yield* verify("nothing")).exitCode).toBe(2);
  }).pipe(Effect.scoped),
);

test(
  "a test that fails in another way when run again is not deterministic",
  Effect.gen(function* () {
    const { verify } = yield* checkout({
      "test/differs.test.ts": `import { test } from "bun:test";
test("differs", () => {
  // The lane's id in letters: another in every run.
  throw new Error([...(process.env.IAE_LANE ?? "")].map((c) => "ghijklmnopqrstuv"[parseInt(c, 16)]).join(""));
});
`,
    });
    const { output, exitCode } = yield* verify();
    expect(output).toContain(
      "NOT DETERMINISTIC: test/differs.test.ts fails again when run alone, but in another way:",
    );
    expect(exitCode).toBe(1);
  }),
);

test(
  "tests that need the ones written before them are red, and named so; the order can be had again",
  Effect.gen(function* () {
    const { verify } = yield* checkout({
      // All of ten shuffled tests in their written order: once in 3.6 million inputs.
      "test/order.test.ts": `import { expect, test } from "bun:test";
let last = 0;
for (let n = 1; n <= 10; n++) test("test " + n, () => { expect(last).toBe(n - 1); last = n; });
`,
    });
    const first = yield* verify();
    expect(first.output).toContain("ORDER: test/order.test.ts fails again when run alone, but");
    expect(first.exitCode).toBe(1);
    const failure = /^ {2}test \d+ {2}test\/order.*$/m.exec(first.output)?.[0];
    expect(failure).toBeDefined();

    const seed = /--seed (\d+) /.exec(first.output)?.[1] ?? "";
    const again = yield* verify("--seed", seed);
    expect(again.output).toContain(`${failure}\n`);
  }).pipe(Effect.scoped),
);

test(
  "what a test leaves on Docker's engine fails it, and is removed; so is what a killed run left",
  Effect.gen(function* () {
    const { home, verify } = yield* checkout({
      "test/leaves.test.ts": `import { test } from "bun:test";
test("leaves a volume", () => {
  Bun.spawnSync(["docker", "volume", "create", "iae-left-" + process.env.IAE_LANE]);
});
`,
    });
    // A lane whose run is gone: its lock is there, and nobody holds it.
    const id = Str.slice(0, 8)(SecureRandom.uuidV4Unsafe());
    const dead = `${home}/.cache/infra-as-effect/lanes/${id}`;
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(dead, { recursive: true });
    yield* fs.writeFileString(`${dead}.lock`, "");
    yield* Process.run("docker", ["volume", "create", `iae-left-${id}`]);

    const { output, exitCode } = yield* verify();
    expect(output).toMatch(/left behind: volume iae-left-[0-9a-f]{8}\n/);
    expect(exitCode).toBe(1);
    const left = /iae-left-[0-9a-f]{8}/.exec(output)?.[0] ?? "";
    const volumes = yield* Process.run("docker", ["volume", "ls", "--quiet"]);
    expect(volumes).not.toContain(left);
    expect(volumes).not.toContain(id);
    const still = yield* fs.exists(dead);
    expect(still).toBe(false);
  }).pipe(Effect.scoped),
);

test(
  "what can't be removed fails the file that left it, and no other run",
  Effect.gen(function* () {
    // Not named after the lane, so not the runner's to remove: it keeps the volume in use.
    const holder = `iae-holder-${Str.slice(0, 8)(SecureRandom.uuidV4Unsafe())}`;
    const { verify } = yield* checkout({
      "test/holds.test.ts": `import { test } from "bun:test";
test("leaves a volume in use", () => {
  Bun.spawnSync(["docker", "create", "--name", "${holder}", "--volume", "iae-left-" + process.env.IAE_LANE + ":/data", "${imageRef(alpineImage)}"]);
});
`,
      "test/one.test.ts": passing,
    });
    const { output, exitCode } = yield* verify();
    const volume = /left behind: volume (iae-left-[0-9a-f]{8})/.exec(output)?.[1] ?? "";
    yield* Effect.addFinalizer(() =>
      Process.exec("docker", ["rm", "--force", holder]).pipe(
        Effect.andThen(Process.exec("docker", ["volume", "rm", "--force", volume])),
        Effect.ignore,
      ),
    );
    expect(output).toContain("can't be removed");
    expect(output).toContain("1 of 2 passed");
    expect(exitCode).toBe(1);

    const next = yield* verify("one");
    expect(next.output).toContain("left by an earlier run: ");
    expect(next.exitCode).toBe(0);
  }).pipe(Effect.scoped),
);

test(
  "a container that would remove itself but never started is left behind, and removed",
  Effect.gen(function* () {
    const { verify } = yield* checkout({
      "test/creates.test.ts": `import { expect, test } from "bun:test";
test("creates", () => {
  const name = "iae-created-" + process.env.IAE_LANE;
  expect(Bun.spawnSync(["docker", "create", "--rm", "--name", name, "${imageRef(alpineImage)}"]).exitCode).toBe(0);
});
`,
    });
    const { output, exitCode } = yield* verify();
    const left = /left behind: container (iae-created-[0-9a-f]{8})\n/.exec(output)?.[1];
    expect(left).toBeDefined();
    expect(exitCode).toBe(1);
    const containers = yield* Process.run("docker", ["ps", "--all", "--format", "{{.Names}}"]);
    expect(containers).not.toContain(left);
  }).pipe(Effect.scoped),
);

test(
  "a container Docker is just removing by itself isn't left behind",
  Effect.gen(function* () {
    const { verify } = yield* checkout({
      "test/kills.test.ts": `import { expect, test } from "bun:test";
test("kills", () => {
  const name = "iae-killed-" + process.env.IAE_LANE;
  expect(Bun.spawnSync(["docker", "run", "--detach", "--rm", "--name", name, "${imageRef(alpineImage)}", "sleep", "600"]).exitCode).toBe(0);
  expect(Bun.spawnSync(["docker", "kill", name]).exitCode).toBe(0);
});
`,
    });
    const { output } = yield* verify("--times", "3");
    expect(output).toContain("3 of 3 passed");
  }).pipe(Effect.scoped),
);
