/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// The Platform's app backups on one dev guest: the repository, a client, and a job per app as the lab's inventory
// declares them, for containers that carry the contract's name label. A stand-in database keeps running through its
// backup and restore.
import { expect } from "bun:test";
import * as Docker from "@alchemy.run/docker";
import * as Test from "@alchemy.run/test/Bun";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Str from "effect/String";
import * as Backups from "../../src/Backups/index.ts";
import { SshClient } from "../../src/lib/Ssh/SshClient.ts";
import { nameLabel } from "../../src/Platform/Contract.ts";
import * as DockerSsh from "../../src/providers/Docker/index.ts";
import * as Host from "../../src/providers/Host/index.ts";
import { pinnedImage, type Target } from "../../src/Target.ts";
import * as Dev from "../fixtures/DevGuests.ts";
import { alpineImage } from "../fixtures/Docker.ts";

const { Data, Restic } = Backups;

const harness = Dev.harness();

const { test, beforeAll } = Test.make({
  providers: Layer.mergeAll(DockerSsh.providers(), Host.providers(), Backups.providers()).pipe(
    Layer.provide(harness.layer),
    Layer.orDie,
  ),
});

/** Where the job's failures go, on the guest. */
const alertLog = "/tmp/infra-backup-alerts";

const fixture = beforeAll(
  Effect.gen(function* () {
    const { stage, options } = yield* harness.start({ name: "app-backups", guests: 1 });
    const guest = yield* Effect.fromOption(Arr.get(stage.guests, 0));
    yield* Dev.inGuest(guest, "mkdir /tank/backups");
    const line = yield* Dev.inGuest(guest, "cat /etc/ssh/ssh_host_ed25519_key.pub");
    const hostKey = Arr.join(Arr.take(Str.split(Str.trim(line), " "), 2), " ");
    const ssh = yield* SshClient.make(options);
    return { guest, hostKey, ssh };
  }),
  { timeout: 600_000 },
);

/** The stand-in database's backup: its dump copies its data while it runs, its restore copies it back. */
const db: Backups.Restic.AppBackup = {
  name: "db",
  dump: "mkdir -p /var/backup && cp /data/data.txt /var/backup/data.txt",
  files: "/var/backup",
  restore: "cp /var/backup/data.txt /data/data.txt",
};
/** An app whose dump fails. */
const broken: Backups.Restic.AppBackup = {
  name: "broken",
  dump: "echo no database here >&2; exit 3",
  files: "/var/backup",
};
/** An app the inventory declares, with no container running. */
const gone: Backups.Restic.AppBackup = { name: "gone", dump: "true", files: "/var/backup" };

/** The backups, a job for each of the three apps, and the containers of `db` and `broken`. */
const lab = (guest: Dev.Guest, hostKey: string) =>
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
    const client = yield* Restic.Client("backups", {
      target,
      repository,
      key,
      password: Redacted.make(Bun.randomUUIDv7()),
      alert: { command: `printf '%s\\n' "$1" >> ${alertLog}` },
    });
    const job = yield* Restic.AppJob("db-backup", { client, backup: db });
    yield* Restic.AppJob("broken-backup", { client, backup: broken });
    yield* Restic.AppJob("gone-backup", { client, backup: gone });
    const image = yield* pinnedImage("image", alpineImage, target);
    const container = (name: string) =>
      Docker.Container(name, {
        context,
        image,
        name: `app-backups-${name}`,
        command: ["sleep", "infinity"],
        labels: { [nameLabel]: name },
        init: true,
        dnsSearch: ["."],
        start: true,
      });
    yield* container("db");
    yield* container("broken");
    return job;
  }).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "destroy"));

test.provider(
  "an app's dump is backed up while it runs; a failing dump or a missing container fails its job with an alert; a restore brings the data back into the running container",
  (stack) =>
    Effect.gen(function* () {
      const { guest, hostKey, ssh } = yield* fixture;
      yield* stack.destroy();
      const job = yield* stack.deploy(lab(guest, hostKey));
      const onGuest = Effect.provideService(SshClient, ssh);
      const inDb = (script: string) =>
        Dev.inGuest(guest, `docker exec app-backups-db sh -c '${script}'`);
      const started = () =>
        Dev.inGuest(guest, "docker inspect --format '{{.State.StartedAt}}' app-backups-db");
      yield* inDb("mkdir -p /data && echo first > /data/data.txt");
      const before = yield* started();

      const run = (backup: Backups.Restic.AppBackup) =>
        Dev.execInGuest(
          guest,
          `rm -f ${alertLog}; ${Restic.jobScriptPath(Restic.appJobName(backup.name))}; s=$?; cat ${alertLog} 2>/dev/null; exit $s`,
        );
      const backedUp = yield* run(db);
      expect(backedUp.exitCode).toBe(0);
      expect(Str.trim(backedUp.stdout)).toBe("backup app-db done");
      const failed = yield* Effect.all([run(broken), run(gone)], { concurrency: 1 });
      expect(Arr.map(failed, (result) => result.exitCode)).toEqual([1, 1]);
      expect(Arr.getUnsafe(failed, 0).stdout).toContain("backup app-broken on ");
      expect(Arr.getUnsafe(failed, 0).stdout).toContain("the dump failed: no database here");
      expect(Arr.getUnsafe(failed, 1).stdout).toContain("not one running container of gone");

      const taken = yield* Restic.snapshots({ ...job, name: Restic.appJobName("db") }).pipe(
        onGuest,
      );
      expect(Arr.map(taken, (snapshot) => [snapshot.paths, snapshot.tags])).toEqual([
        [["/backup/app-db"], ["app-db"]],
      ]);

      // The data changes, and a stray file lands in the backup folder; the restore brings back the first and
      // removes the stray one, in the same running container.
      yield* inDb("echo second > /data/data.txt && touch /var/backup/stray");
      const restored = yield* Restic.restoreApp(job, db, { snapshot: "latest" }).pipe(onGuest);
      expect(restored.id).toBe(Arr.getUnsafe(taken, 0).id);
      const after = yield* Effect.all(
        {
          data: inDb("cat /data/data.txt"),
          folder: inDb("ls -A /var/backup"),
          started: started(),
          left: Dev.inGuest(guest, "ls -A /var/tmp | grep -c infra- || true"),
        },
        { concurrency: 1 },
      );
      expect(after).toEqual({
        data: "first",
        folder: "data.txt",
        started: before,
        left: "0",
      });

      yield* stack.destroy();
    }),
  { timeout: 600_000 },
);
