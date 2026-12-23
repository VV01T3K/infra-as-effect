/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// The rule that lets the guests' backups in, on Proxmox VE in QEMU (test/fixtures/ProxmoxVe.ts) with its firewall on as
// the live machines have it: everything dropped but what a rule lets in. The guests are addresses in a network namespace
// of the node's (`pve-firewall simulate` can't read a rule with several addresses).
import { expect } from "bun:test";
import * as Test from "@alchemy.run/test/Bun";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Record from "effect/Record";
import * as Schedule from "effect/Schedule";
import * as Str from "effect/String";
import { MachineFirewallRule } from "../../src/Lab/MachineFirewall.ts";
import { CertificateAuthority } from "../../src/lib/Ssh/CertificateAuthority.ts";
import { makeIdentity, SshClient } from "../../src/lib/Ssh/SshClient.ts";
import * as Host from "../../src/providers/Host/index.ts";
import { actions } from "../fixtures/Plan.ts";
import * as Check from "../fixtures/ProxmoxVe.ts";

const client = Deferred.makeUnsafe<SshClient["Service"]>();

const { test, beforeAll } = Test.make({
  providers: Host.providers().pipe(
    Layer.provide(client.pipe(Deferred.await, Layer.effect(SshClient))),
  ),
  sidecar: false,
});

const fixture = beforeAll(
  Effect.gen(function* () {
    const stage = yield* Check.stage("machine-firewall");
    const ca = yield* CertificateAuthority.makeLocal;
    const reach = yield* stage.trust(ca);
    const identity = yield* makeIdentity({ principals: ["root"], validity: "1 hour" }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );
    const ssh = yield* SshClient.make({ identity, user: "root", ...reach });
    yield* Deferred.succeed(client, ssh);
    return { ssh, node: stage.node };
  }),
  { timeout: 60 * 60_000 },
);

const others = "infra-as-script: SSH for deploy";

const guests = {
  zoltan: "10.20.0.10",
  engi: "10.20.0.20",
  deploy: "10.20.0.31",
  mantis: "10.20.0.50",
} as const;

test.provider(
  "lets in the addresses it names to its port and nobody else, follows a change, and leaves the machine's other rules",
  (stack) =>
    Effect.gen(function* () {
      const { ssh, node } = yield* fixture;
      const create = "pvesh create /cluster/firewall/rules --type in --action ACCEPT --proto tcp";
      // This computer stays let in, as the live machines' own networks are: by the address set `management`.
      yield* ssh.run(
        node,
        `ip netns add guests
ip link add guests0 type veth peer name eth0 netns guests
ip addr add 10.20.0.1/24 dev guests0 && ip link set guests0 up && ip -n guests link set eth0 up
for source in ${Arr.join(Record.values(guests), " ")}; do ip -n guests addr add "$source/24" dev eth0; done
${create} --dport 22 --source ${guests.deploy} --enable 1 --comment '${others}'
pvesh create /cluster/firewall/ipset --name management
pvesh create /cluster/firewall/ipset/management --cidr "\${SSH_CLIENT%% *}"
pvesh set /cluster/firewall/options --enable 1 --policy_in DROP`,
      );
      /** Which of `sources` reach `port` of the node. */
      const reaching = (port: number) =>
        ssh
          .run(
            node,
            `for source in ${Arr.join(Record.values(guests), " ")}; do
  ip netns exec guests perl -MIO::Socket::INET -e 'exit !IO::Socket::INET->new(LocalAddr => $ARGV[0], PeerAddr => "10.20.0.1", PeerPort => $ARGV[1], Timeout => 1)' "$source" ${port} && echo "$source"
done; true`,
          )
          .pipe(Effect.map((lines) => Arr.filter(Str.split(lines, "\n"), Str.isNonEmpty)));
      const comments = ssh.run(
        node,
        `pvesh get /cluster/firewall/rules --output-format json | perl -MJSON -0777 -ne 'print join "\\n", sort map { $_->{comment} } @{decode_json($_)}'`,
      );
      const rule = (...sources: readonly [string, ...Array<string>]) =>
        MachineFirewallRule("backups", { host: node, name: "backups", sources, port: 22 });

      yield* stack.destroy();
      // Proxmox VE applies a change within 10 seconds.
      const settled = (expected: ReadonlyArray<string>) =>
        reaching(22).pipe(
          Effect.repeat({
            schedule: Schedule.spaced("1 second"),
            until: (found) => Equal.equals(found, expected),
            times: 15,
          }),
        );
      const before = yield* settled([guests.deploy]);
      expect(before).toEqual([guests.deploy]);

      yield* stack.deploy(rule(guests.zoltan, guests.engi));
      const both = [guests.zoltan, guests.engi, guests.deploy];
      const after = yield* settled(both);
      expect(after).toEqual(both);
      const api = yield* reaching(8006);
      expect(api).toEqual([]);
      const again = yield* stack.plan(rule(guests.zoltan, guests.engi));
      expect(actions(again)).toEqual({ backups: "noop" });

      yield* stack.deploy(rule(guests.zoltan, guests.mantis));
      const other = [guests.zoltan, guests.deploy, guests.mantis];
      const changed = yield* settled(other);
      expect(changed).toEqual(other);
      const now = yield* comments;
      expect(now).toBe(`infra-as-effect: backups\n${others}`);

      yield* stack.destroy();
      const left = yield* comments;
      expect(left).toBe(others);
    }),
  { timeout: 120_000 },
);
