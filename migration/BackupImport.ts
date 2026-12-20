// One-time, for the switch-over (migration/README.md); deleted with this folder once it is done.
import * as Effect from "effect/Effect";
import { quote } from "../src/lib/Ssh/SshClient.ts";
import { MigrationError } from "./ForgejoSecrets.ts";

/**
 * The shell, run as root on a backup job's machine, that puts `from` (a directory there) into the new backup
 * repository as one snapshot of the job `job`: through the job's own restic wrapper (src/Backups/Restic.ts), at the
 * path and with the tag the job's nightly backup uses, so the new restore (`Restic.restore`) reads it like any other
 * of the job's snapshots. `directory` is the client's directory (Restic.Client's default).
 */
export const importCommand = (options: {
  readonly job: string;
  readonly from: string;
  readonly directory?: string;
}) =>
  Effect.gen(function* () {
    const { job, from, directory = "/etc/infra-backup" } = options;
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(job)) {
      return yield* MigrationError.make({ message: `"${job}" is no job name` });
    }
    // It goes into docker run --mount, which a comma or a colon would split.
    for (const path of [from, directory]) {
      if (!/^\/[A-Za-z0-9._/-]+$/.test(path)) {
        return yield* MigrationError.make({ message: `"${path}" is no plain absolute path` });
      }
    }
    return `set -eu
[ -d ${quote(from)} ] && [ -n "$(ls -A ${quote(from)})" ] || { echo ${quote(`${from} is missing or empty`)} >&2; exit 1; }
${quote(`${directory}/restic`)} --mount ${quote(`type=bind,source=${from},target=/backup/${job},readonly`)} -- backup --quiet --retry-lock 30m --tag ${quote(job)} ${quote(`/backup/${job}`)}
${quote(`${directory}/restic`)} -- snapshots --tag ${quote(job)}
`;
  });
