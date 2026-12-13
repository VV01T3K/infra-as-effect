import { adopt } from "alchemy/AdoptPolicy";
import * as Namespace from "alchemy/Namespace";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Host from "../providers/Host/index.ts";
import { directory, type Target } from "../Target.ts";
import { type Discord, scriptPath as alertPath } from "./Discord.ts";

export interface DiskAlertsProps {
  /** A Proxmox machine (Debian, systemd). */
  readonly target: Pick<Target, "host">;
  /** What `Discord` returned for the same target. */
  readonly discord: Discord;
  /**
   * Also report ZFS's events: on the machine with the NAS pool.
   * @default false
   */
  readonly zfs?: boolean;
}

const smartdAlertPath = "/usr/local/sbin/infra-smartd-alert";
const smartdConfPath = "/usr/local/sbin/infra-smartd-conf";
/**
 * Written at each start of smartd, in a directory systemd removes when smartd stops; `/etc/smartd.conf` stays the
 * package's.
 */
export const smartdConf = "/run/infra-smartd/smartd.conf";
const dropInDirectory = "/etc/systemd/system/smartmontools.service.d";

const smartdAlert = `#!/bin/sh
# Managed by infra-as-effect (src/Alerts/DiskAlerts.ts): smartd runs this for every warning (-M exec).
exec ${alertPath} "SMART: \${SMARTD_DEVICEINFO:-\${SMARTD_DEVICE:-?}}: \${SMARTD_FAILTYPE:-?}: \${SMARTD_MESSAGE:-}"
`;

/**
 * Lists every whole disk present, by a stable name (its WWN, else its NVMe, ATA or USB name), with the type smartctl
 * needs: USB bridges need "sat". Self-tests: short every Sunday at 06:00, long on the 1st at 07:00 (NVMe disks only
 * report), away from the monthly scrub, the nightly backups and CI's checks.
 */
const smartdConfScript = `#!/bin/sh
# Managed by infra-as-effect (src/Alerts/DiskAlerts.ts): writes smartd's configuration at each start of smartd, for
# exactly the disks present then. Each deploy also restarts smartd when the disks present differ.
set -eu
out="$1"
alert="-m root -M exec ${smartdAlertPath}"
tests="(S/../../7/06|L/../01/./07)"
# Read first: a failing lsblk stops here instead of writing a list with no disks.
disks=$(lsblk -dnpo NAME,TYPE,TRAN)
{
  echo "# Written by $0 when smartd started."
  printf '%s\n' "$disks" | while read -r dev type tran; do
    [ "$type" = disk ] || continue
    # Compressed RAM, no SMART.
    case "$dev" in /dev/zram*) continue ;; esac
    id="$dev"
    for l in /dev/disk/by-id/wwn-* /dev/disk/by-id/nvme-eui.* /dev/disk/by-id/nvme-* /dev/disk/by-id/ata-* /dev/disk/by-id/usb-*; do
      case "$l" in *-part*) continue ;; esac
      [ "$(readlink -f "$l")" = "$dev" ] && { id="$l"; break; }
    done
    case "\${tran:-}" in
      nvme) echo "$id -d nvme -a -W 4,70,80 $alert" ;;
      usb) echo "$id -d sat -a -n standby,q -s $tests -W 4,50,55 $alert" ;;
      *) echo "$id -d auto -a -n standby,q -s $tests -W 4,50,55 $alert" ;;
    esac
  done
} > "$out.new"
mv "$out.new" "$out"
`;

const dropIn = `# Managed by infra-as-effect (src/Alerts/DiskAlerts.ts): smartd reads the disks present at its start.
[Service]
RuntimeDirectory=infra-smartd
ExecStartPre=${smartdConfPath} ${smartdConf}
ExecStart=
ExecStart=/usr/sbin/smartd -n -c ${smartdConf} $smartd_opts
`;

/**
 * ZED's settings: problems only (a disk that faults or drops off, checksum and I/O errors, scrubs and resilvers that
 * end with errors), at most one message per kind of event an hour, to Discord's Slack-compatible address.
 */
export const renderZedRc = (
  webhook: string,
) => `# Managed by infra-as-effect (src/Alerts/DiskAlerts.ts).
ZED_EMAIL_ADDR="root"
ZED_NOTIFY_INTERVAL_SECS=3600
ZED_NOTIFY_VERBOSE=0
ZED_SLACK_WEBHOOK_URL="${webhook}/slack"
ZED_USE_ENCLOSURE_LEDS=1
ZED_SYSLOG_SUBCLASS_EXCLUDE="history_event"
`;

/**
 * Disk warnings from a Proxmox machine to Discord: smartd watches every whole disk (health, bad sectors, errors,
 * temperature) and runs self-tests; with `zfs`, ZFS's event daemon reports the pool's problems.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const DiskAlerts = (id: string, props: DiskAlertsProps) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const { target, discord } = props;
      const smartmontools = yield* Host.Package("smartmontools", {
        host: target.host,
        name: "smartmontools",
      });
      const alert = yield* Host.File("smartd-alert", {
        host: discord.host,
        path: smartdAlertPath,
        content: smartdAlert,
        mode: "0755",
      });
      const generator = yield* Host.File("smartd-conf", {
        host: target.host,
        path: smartdConfPath,
        content: smartdConfScript,
        mode: "0755",
      });
      const dir = yield* directory("smartd-drop-in-directory", target, dropInDirectory);
      const unit = yield* Host.File("smartd-drop-in", {
        host: dir.host,
        path: `${dropInDirectory}/infra-as-effect.conf`,
        content: dropIn,
      });
      // The package enables and starts smartd: taking it over is an adoption.
      const smartd = yield* Host.Service("smartd", {
        host: Output.map(
          Output.all(smartmontools.host, alert.host, generator.host, unit.host),
          () => target.host,
        ),
        name: "smartmontools",
        restartOn: [alert.revision, generator.revision, unit.revision],
      }).pipe(adopt(true));
      // A disk swapped since smartd started: each deploy compares the disks present with smartd's list. smartd just
      // started holds it already: an adoption.
      yield* Host.Command("smartd-disks", {
        host: smartd.host,
        run: "systemctl restart smartmontools",
        check: `[ -x ${smartdConfPath} ] || exit 1
[ -e ${smartdConf} ] || exit 1
f=$(mktemp) || exit 2
trap 'rm -f "$f" "$f.new"' EXIT
${smartdConfPath} "$f" || exit 2
# 0 the same, 1 different, 2 an error: as the check's own exit codes.
cmp -s "$f" ${smartdConf}`,
        undo: `rm -f ${smartdConf}`,
      }).pipe(adopt(true));

      if (props.zfs !== true) return { smartd };

      // The package's file, taken over; root's alone, since it holds the webhook.
      const zedRc = yield* Host.File("zed-rc", {
        host: target.host,
        path: "/etc/zfs/zed.d/zed.rc",
        content: discord.webhook.pipe(
          Output.asOutput,
          Output.map((url) => url.pipe(Redacted.value, renderZedRc, Redacted.make)),
        ),
        mode: "0600",
      }).pipe(adopt(true));
      const zed = yield* Host.Service("zed", {
        host: zedRc.host,
        name: "zfs-zed",
        restartOn: [zedRc.revision],
      }).pipe(adopt(true));
      return { smartd, zed };
    }),
  );
