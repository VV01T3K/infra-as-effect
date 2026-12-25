// CI's deploys of the lab (migration/workflows, `.forgejo/workflows` once the lab runs from here): what they name exists.
import { expect } from "bun:test";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Live from "../../src/Lab/Live.ts";
import { selected } from "../../stacks/deploy.ts";
import { order } from "../../stacks/run.ts";
import * as Test from "../fixtures/Harness.ts";

const { test } = Test.make({ providers: Layer.empty });

const Workflow = Schema.Struct({
  concurrency: Schema.Struct({ group: Schema.String, "cancel-in-progress": Schema.Boolean }),
  env: Schema.Struct({ DOCKER_HOST: Schema.String, REPOSITORY: Schema.String }),
  jobs: Schema.Record(
    Schema.String,
    Schema.Struct({
      "runs-on": Schema.String,
      steps: Schema.Array(Schema.Struct({ run: Schema.String })),
    }),
  ),
});

const read = Effect.fnUntraced(function* (name: string) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(`${import.meta.dir}/../../migration/workflows/${name}.yml`);
  return yield* Schema.decodeUnknownEffect(Workflow)(Bun.YAML.parse(text));
});

/** Each job's runner, and its last command. */
const commands = ({ jobs }: typeof Workflow.Type) =>
  Arr.map(Record.values(jobs), (job) => [job["runs-on"], job.steps.at(-1)?.run]);

test(
  "CI deploys every stack, the deploy runner from the standby one, through the lab's own Docker, one run at a time",
  Effect.gen(function* () {
    const deploy = yield* read("deploy");
    const drift = yield* read("drift");
    expect(commands(deploy)).toEqual([
      ["deploy", "bun stacks/deploy.ts --except runner"],
      ["standby", "bun stacks/deploy.ts runner"],
    ]);
    expect(commands(drift)).toEqual([["deploy", "bun stacks/drift.ts"]]);
    expect(selected([], ["runner"])).toEqual(Arr.filter(order, (stack) => stack !== "runner"));
    expect(selected(["runner"], [])).toEqual(["runner"]);

    const { owner, name } = Live.forgejo.repository;
    for (const { concurrency, env } of [deploy, drift]) {
      expect(concurrency).toEqual({ group: "lab", "cancel-in-progress": false });
      expect(env.DOCKER_HOST).toBe(`ssh://root@${Live.guests.torus.deploy.address}`);
      expect(env.REPOSITORY).toBe(`https://${Live.serviceNames.forgejo}/${owner}/${name}.git`);
    }
  }),
);
