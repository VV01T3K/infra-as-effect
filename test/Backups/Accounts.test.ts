// Accounts on a guest are added and removed by resources the engine runs in parallel: none of the edits is lost.
import { expect } from "bun:test";
import * as Test from "@alchemy.run/test/Bun";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { addUser, deleteUser } from "../../src/Backups/Restic.ts";
import * as DockerImage from "../../src/lib/DockerImage.ts";
import { quote } from "../../src/lib/Ssh/SshClient.ts";
import { docker } from "../fixtures/Docker.ts";

const { test } = Test.make({ providers: Layer.empty });

const alpine =
  "alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf";

/** Runs every script at once in the background, then fails if any of them failed. */
const atOnce = (scripts: ReadonlyArray<string>) =>
  Arr.join(
    Arr.map(scripts, (script) => `sh -c ${quote(script)} & pids="$pids $!"`),
    "\n",
  ) + '\nfor pid in $pids; do wait "$pid"; done; pids=';

test(
  "accounts added and removed at once on Alpine are all added and all removed",
  Effect.gen(function* () {
    yield* DockerImage.ensurePulled(alpine);
    const names = Arr.makeBy(8, (i) => `acct${i}`);
    const script = `set -e
${atOnce(Arr.map(names, (name, i) => addUser({ name, home: "/var/empty", unlocked: i % 2 === 0 })))}
echo added; grep -c '^acct' /etc/passwd /etc/group /etc/shadow
${atOnce(Arr.map(names, deleteUser))}
echo removed; grep -c '^acct' /etc/passwd /etc/group /etc/shadow || true`;
    const out = yield* docker(["run", "--rm", "--network", "none", alpine, "sh", "-c", script]);
    expect(out).toBe(
      "added\n/etc/passwd:8\n/etc/group:8\n/etc/shadow:8\nremoved\n/etc/passwd:0\n/etc/group:0\n/etc/shadow:0",
    );
  }),
  { timeout: 120_000 },
);
