/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// The switch-over's backup import (migration/; deleted with it): an old backup's files, put into the new repository
// through a job's restic wrapper, are what the new restore brings back.
import { expect } from "bun:test";
import * as Docker from "@alchemy.run/docker";
import * as Test from "@alchemy.run/test/Bun";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Str from "effect/String";
import { importCommand } from "../../migration/BackupImport.ts";
import * as Backups from "../../src/Backups/index.ts";
import { SshClient } from "../../src/lib/Ssh/SshClient.ts";
import * as DockerSsh from "../../src/providers/Docker/index.ts";
import * as Host from "../../src/providers/Host/index.ts";
import type { Target } from "../../src/Target.ts";
import * as Dev from "../fixtures/DevGuests.ts";

const { Data, Restic } = Backups;

const harness = Dev.harness();

const { test, beforeAll } = Test.make({
  providers: Layer.mergeAll(DockerSsh.providers(), Host.providers(), Backups.providers()).pipe(
    Layer.provide(harness.layer),
    Layer.orDie,
  ),
});

const fixture = beforeAll(
  Effect.gen(function* () {
    const { stage, options } = yield* harness.start({ name: "migration-import", guests: 1 });
    const guest = yield* Effect.fromOption(Arr.get(stage.guests, 0));
    yield* Dev.inGuest(guest, "mkdir /tank/backups");
    const line = yield* Dev.inGuest(guest, "cat /etc/ssh/ssh_host_ed25519_key.pub");
    const hostKey = Arr.join(Arr.take(Str.split(Str.trim(line), " "), 2), " ");
    const ssh = yield* SshClient.make(options);
    return { guest, hostKey, ssh };
  }),
  { timeout: 600_000 },
);

/** The new backups on one guest: the repository, and a client writing to it over SFTP. */
const backups = (guest: Dev.Guest, hostKey: string) =>
  Effect.gen(function* () {
    const context = yield* Docker.Context("engine", { docker: `host=ssh://root@${guest.address}` });
    const target: Target = { host: guest.address, context };
    const key = yield* Restic.WriterKey("key");
    const repository = yield* Restic.Repository("repository", {
      host: guest.address,
      hostKey,
      writers: { guest: key.publicKey },
      backup: Data.exempt("a test's repository, removed with the test"),
    });
    return yield* Restic.Client("backups", {
      target,
      repository,
      key,
      password: Redacted.make(Bun.randomUUIDv7()),
    });
  }).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "destroy"));

test.provider(
  "an old backup's files, imported through the job's wrapper, are the job's newest snapshot and restore as they were",
  (stack) =>
    Effect.gen(function* () {
      const { guest, hostKey, ssh } = yield* fixture;
      yield* stack.destroy();
      const client = yield* stack.deploy(backups(guest, hostKey));
      // What infra-as-script's openbao backup holds: one snapshot file, here with a folder for good measure.
      yield* Dev.inGuest(
        guest,
        "set -e; mkdir -p /var/tmp/import/openbao/more; head -c 1048576 /dev/urandom > /var/tmp/import/openbao/openbao.snap; echo kept > /var/tmp/import/openbao/more/note",
      );
      const command = yield* importCommand({
        job: "openbao",
        from: "/var/tmp/import/openbao",
        directory: client.directory,
      });
      yield* Dev.inGuest(guest, command);

      const job = { name: "openbao", host: guest.address, directory: client.directory };
      const taken = yield* Restic.snapshots(job).pipe(Effect.provideService(SshClient, ssh));
      expect(taken).toHaveLength(1);
      expect(Arr.map(taken, (snapshot) => [snapshot.paths, snapshot.tags])).toEqual([
        [["/backup/openbao"], ["openbao"]],
      ]);
      yield* Restic.restore(job, { snapshot: "latest", into: "/var/tmp/restored" }).pipe(
        Effect.provideService(SshClient, ssh),
      );
      const same = yield* Dev.inGuest(
        guest,
        "cd /var/tmp && diff -r import/openbao restored && echo same",
      );
      expect(same).toContain("same");

      // A missing or empty folder imports nothing.
      yield* Dev.inGuest(guest, "mkdir /var/tmp/empty");
      const empty = yield* importCommand({
        job: "openbao",
        from: "/var/tmp/empty",
        directory: client.directory,
      });
      const refused = yield* Dev.execInGuest(guest, empty);
      expect(refused.exitCode).not.toBe(0);
      const after = yield* Restic.snapshots(job).pipe(Effect.provideService(SshClient, ssh));
      expect(after).toHaveLength(1);

      yield* Dev.inGuest(guest, "rm -rf /var/tmp/import /var/tmp/restored /var/tmp/empty");
      yield* stack.destroy();
    }),
  { timeout: 600_000 },
);
