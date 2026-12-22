import * as Namespace from "alchemy/Namespace";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import type { Alert } from "../Backups/Restic.ts";
import * as Host from "../providers/Host/index.ts";
import { directory, type Target, type Value } from "../Target.ts";

export interface DiscordProps {
  readonly target: Pick<Target, "host">;
  /** The channel's webhook URL, from OpenBao (`kv/services/alerts`). */
  readonly webhook: Value<Redacted.Redacted>;
}

export interface Discord {
  /** The target's SSH name, once the poster is set up and its test message went out. */
  readonly host: Output.Output<string>;
  /** Posts `"$1"`: what `Restic.Client` and `DiskAlerts` take. */
  readonly alert: Alert;
  readonly webhook: Value<Redacted.Redacted>;
}

const directoryPath = "/etc/infra-alert";
// Not sbin: Alpine has no /usr/local/sbin.
export const scriptPath = "/usr/local/bin/infra-alert";

/**
 * Posts its arguments, or else its standard input, prefixed with the machine's name. Plain sh, awk and curl, on
 * Alpine and Debian alike. curl reads the webhook from its standard input, so it never shows on a command line.
 */
export const script = `#!/bin/sh
# Managed by infra-as-effect (src/Alerts/Discord.ts): posts its arguments, or else its standard input, to the
# Discord alert channel, prefixed with this machine's name.
set -eu
if [ "$#" -gt 0 ]; then msg="$*"; else msg="$(cat)"; fi
# Cut to Discord's limit before escaping, so no escape is cut in half.
body="$(printf '**%s**: %s' "$(hostname)" "$msg" | tr -d '\\000-\\010\\013\\014\\016-\\037' | awk '
  { s = s (NR > 1 ? "\\n" : "") $0 }
  END {
    s = substr(s, 1, 1900)
    gsub(/\\\\/, "\\\\\\\\", s); gsub(/"/, "\\\\\\"", s); gsub(/\\t/, "\\\\t", s); gsub(/\\r/, "", s); gsub(/\\n/, "\\\\n", s)
    printf "{\\"content\\": \\"%s\\"}", s
  }')"
printf 'url = "%s"\\n' "$(cat ${directoryPath}/discord-webhook)" \\
  | curl -fsS --max-time 15 -K - -H 'Content-Type: application/json' --data-binary "$body" -o /dev/null
`;

/**
 * Discord alerts from `target`: `/usr/local/bin/infra-alert <message>` posts to the channel (also by hand, for a
 * test). The first deploy, and every deploy that writes the webhook anew, posts a test message, and fails if it
 * doesn't go through.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const Discord = (id: string, props: DiscordProps) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const { target } = props;
      const curl = yield* Host.Package("curl", { host: target.host, name: "curl" });
      const dir = yield* directory("directory", target, directoryPath);
      const webhook = yield* Host.File("webhook", {
        host: dir.host,
        path: `${directoryPath}/discord-webhook`,
        content: props.webhook,
        mode: "0600",
      });
      const poster = yield* Host.File("script", {
        host: curl.host,
        path: scriptPath,
        content: script,
        mode: "0755",
      });
      const mark = `${directoryPath}/tested`;
      const tested = yield* Host.Command("test-message", {
        host: Output.map(Output.all(webhook.host, poster.host), () => target.host),
        run: Output.interpolate`${scriptPath} "alerts are set up (infra-as-effect)" && echo ${webhook.revision} > ${mark}`,
        check: Output.interpolate`[ "$(cat ${mark} 2>/dev/null)" = ${webhook.revision} ]`,
        undo: `rm -f ${mark}`,
      });
      const discord: Discord = {
        host: tested.host,
        alert: { command: `${scriptPath} "$1"` },
        webhook: props.webhook,
      };
      return discord;
    }),
  );
