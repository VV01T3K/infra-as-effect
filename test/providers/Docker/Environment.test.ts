/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// Alchemy's Docker provider, patched (patches/@alchemy.run%2Fdocker@*.patch), keeps environment values out of what it
// logs and out of its errors, by name only: `NAME=<redacted>`. The run log records both.
import { expect } from "bun:test";
import * as Docker from "@alchemy.run/docker";
import { Docker as DockerCli, type DockerOptions, dockerLive } from "@alchemy.run/docker/Docker";
import * as Test from "@alchemy.run/test/Bun";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Str from "effect/String";
import { docker } from "../../fixtures/Docker.ts";
import * as RunLog from "../../fixtures/RunLog.ts";

const { test } = Test.make({ providers: Docker.providers() });

/** The dev guests' base image, so usually here already. */
const alpine =
  "alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf";

const secret = Redacted.make(`fake-secret-${SecureRandom.uuidV4Unsafe()}`);
const plain = `fake-plain-${SecureRandom.uuidV4Unsafe()}`;

test.provider(
  "a deploy records the container's environment in the run log by name, never by value",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { result: container, log } = yield* RunLog.recorded(
        "docker-environment",
        stack.deploy(
          Docker.Container("container", {
            image: alpine,
            command: ["sleep", "infinity"],
            init: true,
            dnsSearch: ["."],
            start: true,
            environment: { FAKE_SECRET: secret, FAKE_PLAIN: plain },
          }),
        ),
      );
      // The container has the values; the log has its inspect, with the names alone.
      const env = yield* docker([
        "container",
        "inspect",
        "--format",
        "{{json .Config.Env}}",
        container.id,
      ]);
      expect(env).toContain(`FAKE_SECRET=${Redacted.value(secret)}`);
      expect(log).toContain("FAKE_SECRET=<redacted>");
      expect(log).toContain("FAKE_PLAIN=<redacted>");
      expect(log).not.toContain(Redacted.value(secret));
      expect(log).not.toContain(plain);
    }).pipe(
      // Also when an expectation fails: no container left running.
      Effect.ensuring(Effect.orDie(stack.destroy())),
    ),
  { timeout: 120_000 },
);

/** A value of two lines: the CLI echoes it escaped, in quotes, then as is. */
const multiline = `fake-first-${SecureRandom.uuidV4Unsafe()}\nfake-second-${SecureRandom.uuidV4Unsafe()}`;

// No such context: the CLI fails before it reaches any engine.
const missingContext = () => `missing-${SecureRandom.uuidV4Unsafe()}`;

// A swarm service takes its environment as `--env NAME=VALUE` arguments, which Docker's errors carry.
const serviceCreate = (env: Record<string, string>) => (cli: DockerCli["Service"]) =>
  cli.service.create({
    name: "unused",
    image: alpine,
    context: missingContext(),
    env: { FAKE_SECRET: Redacted.value(secret), ...env },
  });

const failed = (
  options: DockerOptions,
  command: (cli: DockerCli["Service"]) => Effect.Effect<unknown, PlatformError.PlatformError>,
) =>
  Effect.gen(function* () {
    const cli = yield* DockerCli;
    return yield* command(cli);
  }).pipe(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- one Docker client per case: the CLI it runs differs.
    Effect.provide(dockerLive(options)),
    Effect.flip,
  );

test(
  "a failed docker command names the environment in its error and the run log, never its values",
  Effect.gen(function* () {
    const cases = [
      // The CLI refuses the context.
      failed({}, serviceCreate({})),
      // No CLI at all: the spawn error holds the command line.
      failed({ bin: `/nonexistent/docker-${SecureRandom.uuidV4Unsafe()}` }, serviceCreate({})),
      // The CLI refuses a variable with no name, echoing the argument.
      failed({}, serviceCreate({ "": multiline })),
      // The same, attached to the flag (`--env=NAME=VALUE`).
      failed({}, (cli) =>
        cli.run([
          "--context",
          missingContext(),
          "service",
          "create",
          "--name",
          "unused",
          `--env=FAKE_SECRET=${Redacted.value(secret)}`,
          `--env==${multiline}`,
          alpine,
        ]),
      ),
      // A CLI that fails with no output, the flag among the two words the error names as its method.
      failed({ bin: "/usr/bin/false" }, (cli) =>
        cli.run(["run", `--env=FAKE_SECRET=${Redacted.value(secret)}`, alpine]),
      ),
    ];
    for (const failure of cases) {
      const { result: error, log } = yield* RunLog.recorded("docker-failure", failure);
      // What the run log records of a failure: its full cause, nested causes too.
      const text = `${error.pipe(Cause.fail, Cause.pretty)}\n${Bun.inspect(error, { depth: 10 })}\n${log}`;
      expect(text).toContain("FAKE_SECRET=<redacted>");
      for (const value of [Redacted.value(secret), ...Str.split(multiline, "\n")]) {
        expect(text).not.toContain(value);
      }
    }
  }),
);
