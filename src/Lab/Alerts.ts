import { adopt } from "alchemy/AdoptPolicy";
import * as Namespace from "alchemy/Namespace";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import type * as Redacted from "effect/Redacted";
import * as Alerts from "../Alerts/index.ts";

export interface LabAlertsProps {
  /** The Discord channel's webhook URL. */
  readonly webhook: Redacted.Redacted;
  /** The Proxmox machines, as SSH names them: their disks' warnings too, and the events of ZFS where `zfs`. */
  readonly machines: Readonly<Record<string, { readonly zfs: boolean }>>;
  /** The guests that back up, each with its SSH destination: `Core`'s failed backups alert through it. */
  readonly guests: Readonly<Record<string, string>>;
}

/** Discord alerts from every machine with something to say. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const LabAlerts = (id: string, props: LabAlertsProps) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const { webhook } = props;
      yield* Effect.forEach(
        Record.toEntries(props.machines),
        ([name, { zfs }]) =>
          Effect.gen(function* () {
            const target = { host: name };
            const discord = yield* Alerts.Discord(`${name}-discord`, { target, webhook });
            yield* Alerts.DiskAlerts(`${name}-disks`, { target, discord, zfs });
            // Machines the stacks didn't make: what they already have (curl, the packages' files) is taken over.
          }).pipe(adopt(true)),
        { concurrency: 1, discard: true },
      );
      yield* Effect.forEach(
        Record.toEntries(props.guests),
        ([name, host]) => Alerts.Discord(`${name}-discord`, { target: { host }, webhook }),
        { concurrency: 1, discard: true },
      );
    }),
  );
