/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// The switch-over's backup import and its steps in the bootstrap run (migration/; deleted with it): an old backup's
// files, put into the new repository through a job's restic wrapper, are what the new restore brings back.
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
import { importOpenBao, oldGuestsStopped } from "../../migration/SwitchOver.ts";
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

/**
 * Proxmox VE's guest commands and settings, as the steps use them, in a dev guest: `pct exec` runs in the guest
 * itself, and a guest runs until `/run/stopped-<vmid>` is there.
 */
const proxmox = `set -e
mkdir -p /etc/pve/lxc /etc/pve/qemu-server
cat > /usr/local/bin/pct <<'EOF'
#!/bin/sh
case "$1" in
status) [ -e "/run/stopped-$2" ] && echo "status: stopped" || echo "status: running" ;;
exec) shift 3; exec "$@" ;;
esac
EOF
chmod +x /usr/local/bin/pct
cp /usr/local/bin/pct /usr/local/bin/qm
cat > /etc/pve/lxc/2010.conf <<'EOF'
hostname: zoltan
net0: name=eth0,bridge=vmbr0,gw=192.0.2.1,ip=192.0.2.10/24,type=veth

[before]
net0: name=eth0,bridge=vmbr0,ip=192.0.2.30/24
EOF
echo 'net0: name=eth0,ip=192.0.2.10/24' > /etc/pve/lxc/3010.conf
echo 'net0: name=eth0,ip=192.0.2.99/24' > /etc/pve/lxc/2099.conf
echo 'ipconfig0: gw=192.0.2.1,ip=192.0.2.30/24' > /etc/pve/qemu-server/2030.conf
`;

test(
  "the switch-over goes on only once the old guests at the new ones' addresses are stopped",
  Effect.gen(function* () {
    const { guest, ssh } = yield* fixture;
    yield* Dev.inGuest(guest, proxmox);
    const stopped = oldGuestsStopped([guest.address], {
      zoltan: { vmid: 3010, address: "192.0.2.10" },
      ci: { vmid: 3030, address: "192.0.2.30" },
    }).pipe(Effect.provideService(SshClient, ssh));

    const refused = yield* Effect.flip(stopped);
    // The container and the VM; not the new guest itself, another address, or a snapshot's.
    expect(Arr.drop(Str.split(refused.message, "\n"), 1)).toEqual([
      `  on ${guest.address}: pct set 2010 --onboot 0 && pct shutdown 2010   (192.0.2.10)`,
      `  on ${guest.address}: qm set 2030 --onboot 0 && qm shutdown 2030   (192.0.2.30)`,
    ]);

    yield* Dev.inGuest(guest, "touch /run/stopped-2010 /run/stopped-2030");
    yield* stopped;
  }),
  { timeout: 600_000 },
);

test.provider(
  "the old OpenBao snapshot becomes the new job's first backup, once",
  (stack) =>
    Effect.gen(function* () {
      const { guest, hostKey, ssh } = yield* fixture;
      yield* stack.destroy();
      const client = yield* stack.deploy(backups(guest, hostKey));
      yield* Dev.inGuest(guest, proxmox);
      const job = { name: "openbao-data", host: guest.address, directory: client.directory };
      const run = importOpenBao({ machine: guest.address, vmid: 3010, job }).pipe(
        Effect.provideService(SshClient, ssh),
      );

      const missing = yield* Effect.flip(run);
      expect(missing.message).toContain("openbao.snap is missing");
      yield* Dev.inGuest(
        guest,
        "mkdir -p /root/import/openbao && head -c 1048576 /dev/urandom > /root/import/openbao/openbao.snap",
      );
      yield* run;
      yield* run;
      const taken = yield* Restic.snapshots(job).pipe(Effect.provideService(SshClient, ssh));
      expect(taken).toHaveLength(1);
      yield* Restic.restore(job, { snapshot: "latest", into: "/var/tmp/restored" }).pipe(
        Effect.provideService(SshClient, ssh),
      );
      yield* Dev.inGuest(
        guest,
        "cmp /root/import/openbao/openbao.snap /var/tmp/restored/openbao.snap && [ ! -e /root/import/openbao-data ] && rm -rf /root/import /var/tmp/restored",
      );
      yield* stack.destroy();
    }),
  { timeout: 600_000 },
);
