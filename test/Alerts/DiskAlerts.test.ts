/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// Discord alerts and disk alerts on a Debian guest standing in for a Proxmox machine. The webhook is a fake inside
// the guest that records each request. smartd's unit skips virtual machines and containers, and every stage is one:
// the test lifts that condition with a runtime drop-in (/run), which a real machine never has. ZED needs the ZFS
// module, which this computer lacks: its daemon isn't run, its notification is, with the settings the component writes.
import { expect } from "bun:test";
import * as Test from "@alchemy.run/test/Bun";
import * as Plan from "alchemy/Plan";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Alerts from "../../src/Alerts/index.ts";
import * as Process from "../../src/lib/Process.ts";
import { CertificateAuthority } from "../../src/lib/Ssh/CertificateAuthority.ts";
import { makeIdentity, type Options, SshClient } from "../../src/lib/Ssh/SshClient.ts";
import * as Host from "../../src/providers/Host/index.ts";
import * as Debian from "../fixtures/DebianGuests.ts";
import type * as Dev from "../fixtures/DevGuests.ts";
import { docker } from "../fixtures/Docker.ts";

const login = Deferred.makeUnsafe<Options>();

const { test, beforeAll } = Test.make({
  providers: Host.providers().pipe(
    Layer.provide(
      Layer.effect(SshClient, Deferred.await(login).pipe(Effect.flatMap(SshClient.make))).pipe(
        Layer.orDie,
      ),
    ),
  ),
});

const hooks = "/tmp/webhook-requests";
const webhook = "http://127.0.0.1:8099/api/webhooks/1/test-token";

/** Answers 204 to every request and appends `<path> <body>` to `hooks`, one line each. */
const fakeWebhook = `use IO::Socket::INET;
my $server = IO::Socket::INET->new(LocalAddr => "127.0.0.1:8099", Listen => 5, ReuseAddr => 1) or die $!;
while (my $client = $server->accept) {
  my ($path, $length) = ("", 0);
  while (my $line = <$client>) {
    $path = $1 if $line =~ m{^POST (\\S+)};
    $length = $1 if $line =~ /^Content-Length: (\\d+)/i;
    last if $line eq "\\r\\n";
  }
  read($client, my $body, $length);
  open(my $log, ">>", "${hooks}") or die $!;
  print $log "$path $body\\n";
  close $log;
  print $client "HTTP/1.1 204 No Content\\r\\nConnection: close\\r\\n\\r\\n";
  close $client;
}
`;

const fixture = beforeAll(
  Effect.gen(function* () {
    const ca = yield* CertificateAuthority.makeLocal;
    const stage = yield* Debian.make({ name: "alerts", guests: 1 }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );
    const guest = yield* Effect.fromOption(Arr.get(stage.guests, 0));
    const identity = yield* makeIdentity({ principals: ["root"], validity: "1 hour" }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );
    yield* Deferred.succeed(login, { identity, knownHosts: stage.knownHosts, user: "root" });
    yield* docker(["exec", "-i", guest.name, "sh", "-c", "cat > /root/webhook.pl"], {
      stdin: fakeWebhook,
    });
    yield* docker(["exec", "-d", guest.name, "perl", "/root/webhook.pl"]);
    yield* docker([
      "exec",
      guest.name,
      "sh",
      "-ec",
      "mkdir -p /run/systemd/system/smartmontools.service.d && printf '[Unit]\\nConditionVirtualization=\\n' > /run/systemd/system/smartmontools.service.d/stage.conf && systemctl daemon-reload",
    ]);
    return { guest };
  }),
  { timeout: 300_000 },
);

const stdoutInGuest = (guest: Dev.Guest, script: string) =>
  docker(["exec", guest.name, "sh", "-c", script]);

const succeedsInGuest = (guest: Dev.Guest, script: string) =>
  Process.exec("docker", ["exec", guest.name, "sh", "-c", script]).pipe(
    Effect.map((output) => output.exitCode === 0),
  );

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/** The requests the fake webhook received since `from` (a count of earlier ones), as path and parsed body. */
const requests = (guest: Dev.Guest, from = 0) =>
  stdoutInGuest(guest, `cat ${hooks} 2>/dev/null || true`).pipe(
    Effect.flatMap((log) =>
      Effect.forEach(
        Arr.drop(Arr.filter(Str.split(log, "\n"), Str.isNonEmpty), from),
        (line) => {
          const [path, ...body] = Str.split(line, " ");
          return decodeJson(Arr.join(body, " ")).pipe(
            Effect.map((parsed) => ({ path, body: parsed })),
          );
        },
        { concurrency: 1 },
      ),
    ),
  );

const actions = (plan: Plan.Plan) =>
  Record.fromEntries(
    Arr.map(Plan.describePlan(plan).resources, (row) => [row.logicalId, row.action] as const),
  );

const stack = (host: string) =>
  Effect.gen(function* () {
    const target = { host };
    const discord = yield* Alerts.Discord("discord", {
      target,
      webhook: Redacted.make(webhook),
    });
    const disks = yield* Alerts.DiskAlerts("disks", { target, discord });
    return { running: disks.smartd.running };
  });

test.provider(
  "disk alerts post a test message once, run smartd on every disk present and post its warnings, and go with the stack",
  (scratch) =>
    Effect.gen(function* () {
      const { guest } = yield* fixture;
      yield* scratch.destroy();

      const deployed = yield* scratch.deploy(stack(guest.address));
      expect(deployed.running).toBe(true);
      const hostname = yield* stdoutInGuest(guest, "hostname");
      const first = yield* requests(guest);
      expect(first).toEqual([
        {
          path: "/api/webhooks/1/test-token",
          body: { content: `**${hostname}**: alerts are set up (infra-as-effect)` },
        },
      ]);
      const webhookFile = yield* stdoutInGuest(
        guest,
        "stat -c '%a %U' /etc/infra-alert/discord-webhook",
      );
      expect(webhookFile).toBe("600 root");

      // smartd runs with the configuration written at its start: one line per whole disk lsblk lists.
      const active = yield* stdoutInGuest(
        guest,
        "systemctl is-active smartmontools && systemctl is-enabled smartmontools",
      );
      expect(active).toBe("active\nenabled");
      const disks = yield* stdoutInGuest(
        guest,
        "lsblk -dnpo NAME,TYPE | awk '$2 == \"disk\" && $1 !~ /zram/ {print $1}'",
      );
      const conf = yield* stdoutInGuest(guest, `grep -v '^#' ${Alerts.smartdConf} | cut -d' ' -f1`);
      expect(conf).toBe(disks);
      const command = yield* stdoutInGuest(
        guest,
        "tr '\\0' ' ' < /proc/$(systemctl show --property=MainPID --value smartmontools)/cmdline",
      );
      expect(command).toContain(`-c ${Alerts.smartdConf}`);

      // Nothing changed: nothing planned, and no second test message.
      const again = yield* scratch.plan(stack(guest.address));
      expect(Arr.dedupe(Record.values(actions(again)))).toEqual(["noop"]);
      yield* scratch.deploy(stack(guest.address));
      const afterRedeploy = yield* requests(guest, 1);
      expect(afterRedeploy).toEqual([]);

      // A disk swapped since smartd started (its list names a disk that is gone): the next deploy restarts smartd.
      const pid = "systemctl show --property=MainPID --value smartmontools";
      const before = yield* stdoutInGuest(guest, pid);
      yield* stdoutInGuest(guest, `echo /dev/disk/by-id/wwn-0xgone >> ${Alerts.smartdConf}`);
      const swapped = yield* scratch.plan(stack(guest.address));
      expect(actions(swapped)).toMatchObject({ "smartd-disks": "update" });
      yield* scratch.deploy(stack(guest.address));
      const relisted = yield* stdoutInGuest(
        guest,
        `grep -v '^#' ${Alerts.smartdConf} | cut -d' ' -f1`,
      );
      expect(relisted).toBe(disks);
      const after = yield* stdoutInGuest(guest, pid);
      expect(after).not.toBe(before);

      // smartd's warning, as smartd hands it over; a message with quotes, backslashes and lines stays one JSON string.
      yield* stdoutInGuest(
        guest,
        "SMARTD_DEVICEINFO='WDC WD40 [SAT]' SMARTD_FAILTYPE=CurrentPendingSector SMARTD_MESSAGE='1 sector \"pending\"' /usr/local/sbin/infra-smartd-alert",
      );
      yield* stdoutInGuest(guest, "printf 'a \\\\ b\\n\"c\"\\tline' | /usr/local/sbin/infra-alert");
      const warnings = yield* requests(guest, 1);
      expect(Arr.map(warnings, (request) => request.body)).toEqual([
        {
          content: `**${hostname}**: SMART: WDC WD40 [SAT]: CurrentPendingSector: 1 sector "pending"`,
        },
        { content: `**${hostname}**: a \\ b\n"c"\tline` },
      ]);

      // A new webhook (here the file put back after an edit) posts the test message again.
      yield* stdoutInGuest(guest, `echo ${webhook}/edited > /etc/infra-alert/discord-webhook`);
      yield* scratch.deploy(stack(guest.address));
      const retested = yield* requests(guest, 3);
      expect(Arr.map(retested, (request) => request.path)).toEqual(["/api/webhooks/1/test-token"]);

      yield* scratch.destroy();
      const left = yield* Effect.all(
        {
          running: succeedsInGuest(guest, "systemctl is-active --quiet smartmontools"),
          dropIn: succeedsInGuest(guest, "[ -e /etc/systemd/system/smartmontools.service.d ]"),
          diskList: succeedsInGuest(guest, `[ -e ${Alerts.smartdConf} ]`),
          alertDirectory: succeedsInGuest(guest, "[ -e /etc/infra-alert ]"),
          scripts: succeedsInGuest(guest, "ls /usr/local/sbin/infra-* 2>/dev/null | grep -q ."),
          smartmontools: succeedsInGuest(
            guest,
            "dpkg-query -W -f='${db:Status-Abbrev}' smartmontools | grep -q '^ii'",
          ),
        },
        { concurrency: "unbounded" },
      );
      expect(left).toEqual({
        running: false,
        dropIn: false,
        diskList: false,
        alertDirectory: false,
        scripts: false,
        smartmontools: false,
      });
    }),
  { timeout: 300_000 },
);

test.provider(
  "ZED's settings post a pool's problem to the webhook's Slack-compatible address",
  () =>
    Effect.gen(function* () {
      const { guest } = yield* fixture;
      yield* docker([
        "exec",
        guest.name,
        "sh",
        "-ec",
        "DEBIAN_FRONTEND=noninteractive apt-get -qq -y --no-install-recommends install zfs-zed curl >/dev/null",
      ]);
      const before = (yield* requests(guest)).length;
      yield* docker(["exec", "-i", guest.name, "sh", "-c", "cat > /root/zed.rc"], {
        stdin: Alerts.renderZedRc(webhook),
      });
      yield* stdoutInGuest(
        guest,
        "printf 'pool: tank\\nstate: DEGRADED' > /root/msg && bash -c '. /root/zed.rc; . /etc/zfs/zed.d/zed-functions.sh; zed_notify_slack_webhook \"ZFS device fault for pool tank\" /root/msg'",
      );
      const posted = yield* requests(guest, before);
      expect(posted).toEqual([
        {
          path: "/api/webhooks/1/test-token/slack",
          body: { text: "*ZFS device fault for pool tank*\n```pool: tank\nstate: DEGRADED\n```" },
        },
      ]);
    }),
  { timeout: 120_000 },
);
