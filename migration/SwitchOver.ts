// One-time, for the switch-over (migration/README.md); deleted with this folder once it is done.
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as Str from "effect/String";
import * as Restic from "../src/Backups/Restic.ts";
import type { LabGuest } from "../src/Lab/Guests.ts";
import { quote, SshClient } from "../src/lib/Ssh/SshClient.ts";
import { importCommand } from "./BackupImport.ts";
import { MigrationError } from "./ForgejoSecrets.ts";

/** Prints every running guest of a Proxmox machine as `<pct or qm> <vmid> <address>`, one line per address. */
export const runningGuests = `set -eu
for conf in /etc/pve/lxc/*.conf /etc/pve/qemu-server/*.conf; do
  [ -e "$conf" ] || continue
  id=$(basename "$conf" .conf)
  case "$conf" in */lxc/*) tool=pct ;; *) tool=qm ;; esac
  [ "$("$tool" status "$id")" = "status: running" ] || continue
  # Up to the first snapshot's section: the guest as it is now.
  sed '/^\\[/,$d' "$conf" | { grep -oE '[ ,]ip=[0-9.]+' || true; } | sed "s/.*=/$tool $id /"
done
`;

/**
 * Fails while a guest that isn't one of the new ones runs at a new one's address: the new guests take the old ones'
 * addresses, so the old ones are stopped first, and kept from starting again at the next boot.
 */
export const oldGuestsStopped = Effect.fn("Migration.oldGuestsStopped")(function* (
  machines: ReadonlyArray<string>,
  guests: Readonly<Record<string, Pick<LabGuest, "vmid" | "address">>>,
) {
  const ssh = yield* SshClient;
  const wanted = Record.values(guests);
  const found = yield* Effect.forEach(
    machines,
    (machine) =>
      ssh.run(machine, runningGuests).pipe(
        Effect.map((lines) =>
          Arr.flatMap(Str.split(Str.trim(lines), "\n"), (line) => {
            const [tool, id, address] = Str.split(line, " ");
            return Arr.some(wanted, (guest) => guest.address === address && `${guest.vmid}` !== id)
              ? [
                  `on ${machine}: ${tool} set ${id} --onboot 0 && ${tool} shutdown ${id}   (${address})`,
                ]
              : [];
          }),
        ),
      ),
    { concurrency: 1 },
  );
  yield* Effect.succeed(Arr.flatten(found)).pipe(
    Effect.filterOrFail(Arr.isReadonlyArrayEmpty, (running) =>
      MigrationError.make({
        message: `old guests still run at the new ones' addresses. Nothing was changed. Stop them, then run again:\n  ${Arr.join(running, "\n  ")}`,
      }),
    ),
  );
});

/** Where the old backup's copy waits on its Proxmox machine, and goes on the guest. */
const imported = "/root/import";

/**
 * Puts infra-as-script's newest OpenBao snapshot, copied beforehand to `/root/import/openbao` on `machine`, into the new
 * backup repository as the first snapshot of `job`, through `vmid`, the job's guest on that machine. Does nothing once
 * the job has a snapshot.
 */
export const importOpenBao = Effect.fn("Migration.importOpenBao")(function* (options: {
  readonly machine: string;
  readonly vmid: number;
  readonly job: Parameters<typeof Restic.snapshots>[0];
}) {
  const { machine, vmid, job } = options;
  const ssh = yield* SshClient;
  const there = yield* Restic.snapshots(job);
  if (Arr.isArrayNonEmpty(there)) return;
  const on = `${imported}/${job.name}`;
  const unpack = `umask 077 && rm -rf ${on} && mkdir -p ${on} && tar -C ${on} -xf -`;
  yield* ssh.run(
    machine,
    `[ -s ${imported}/openbao/openbao.snap ] || { echo '${imported}/openbao/openbao.snap is missing (migration/README.md)' >&2; exit 1; }
tar -C ${imported}/openbao -cf - openbao.snap | pct exec ${vmid} -- sh -c ${quote(unpack)}`,
  );
  const command = yield* importCommand({
    job: job.name,
    from: on,
    directory: job.directory,
  });
  yield* ssh
    .run(job.host, command)
    .pipe(Effect.ensuring(ssh.run(job.host, `rm -rf ${on}`).pipe(Effect.orDie)));
});
