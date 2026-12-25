/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// A Debian guest, set up as the lab's are, and what a deploy makes of one stopped or changed by hand.
import { expect } from "bun:test";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";
import * as Str from "effect/String";
import * as Guests from "../../src/Guests/index.ts";
import * as Host from "../../src/providers/Host/index.ts";
import type { CheckStage } from "../fixtures/ProxmoxVe.ts";
import * as Check from "./check.ts";

const { test, fixture } = Check.make("debian-guest");

const vmid = 301;
const address = "10.0.2.31";

const debian = (stage: CheckStage, memory = 512) =>
  Effect.gen(function* () {
    const guest = yield* Guests.lxc("plain", {
      machine: stage.node,
      names: [address],
      node: stage.node,
      vmid,
      hostname: "debian-guest",
      template: stage.debianTemplate,
      // apt is killed at 256 MB.
      memory,
      disk: 2,
      network: Check.network(address),
      // A name nothing answers at once: the node runs no DNS server.
      nameservers: [stage.nodeAddress],
    });
    // Installed through the check stage's caching package mirror (no general way out).
    const tools = yield* Host.Package("smartmontools", { host: guest.host, name: "smartmontools" });
    return { host: tools.host };
  }).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "destroy"));

test.provider(
  "a Debian guest takes only the run's certificates, and a deploy starts it and its SSH server again when they were stopped",
  (stack) =>
    Effect.gen(function* () {
      const { stage, ssh } = yield* fixture;

      const set = yield* stack.deploy(debian(stage));
      expect(set).toEqual({ host: address });
      const release = yield* ssh.run(address, "cat /etc/debian_version");
      expect(release).toStartWith("13.");
      const settings = yield* Check.sshdSettings({ ssh, address });
      expect(settings).toEqual(Check.certificatesOnly);

      // Nothing changed: the second plan is empty.
      const again = yield* stack.plan(debian(stage));
      expect(Check.changes(again)).toEqual({});

      // sshd stopped by hand is set up again.
      yield* ssh.run(stage.node, `pct exec ${vmid} -- systemctl stop ssh`);
      const stoppedSshd = yield* stack.plan(debian(stage));
      expect(Check.changes(stoppedSshd)).toEqual({
        "plain/ssh": "update",
        smartmontools: "update",
      });
      yield* stack.deploy(debian(stage));
      const repaired = yield* ssh.run(address, "systemctl is-active ssh");
      expect(Str.trim(repaired)).toBe("active");
      // A guest stopped by hand plans its start, and its SSH setup after it, rather than failing to look inside.
      yield* ssh.run(stage.node, `pct stop ${vmid}`);
      const stopped = yield* stack.plan(debian(stage));
      expect(Check.changes(stopped)).toMatchObject({
        "plain/guest": "update",
        "plain/ssh": "update",
      });
      yield* stack.deploy(debian(stage));
      const back = yield* ssh.run(address, "systemctl is-active ssh");
      expect(Str.trim(back)).toBe("active");
      // A change to a guest sets its SSH server up after it, so what logs in waits for the guest.
      const resized = yield* stack.plan(debian(stage, 640));
      expect(Check.changes(resized)).toMatchObject({
        "plain/guest": "update",
        "plain/ssh": "update",
      });

      yield* stack.destroy();
      const left = yield* ssh.exec(stage.node, `pct status ${vmid}`);
      expect(left.stderr).toContain(`lxc/${vmid}.conf' does not exist`);
    }),
);
