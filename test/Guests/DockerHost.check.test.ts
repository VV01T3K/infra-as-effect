/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// An Alpine guest as the lab's Docker hosts are: logged in to with the run's certificates only after its SSH server was
// set up through the node, with Docker in it.
import { expect } from "bun:test";
import * as Docker from "@alchemy.run/docker";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";
import * as Str from "effect/String";
import * as Guests from "../../src/Guests/index.ts";
import * as Process from "../../src/lib/Process.ts";
import { pinnedImage } from "../../src/Target.ts";
import { eventually, whoamiImage } from "../fixtures/Docker.ts";
import type { CheckStage } from "../fixtures/ProxmoxVe.ts";
import * as Check from "./check.ts";

const { test, fixture } = Check.make("docker-host");

const vmid = 300;
const address = "10.0.2.30";

const dockerHost = (stage: CheckStage) =>
  Effect.gen(function* () {
    const guest = yield* Guests.lxc("docker", {
      machine: stage.node,
      names: [address, "docker-guest"],
      node: stage.node,
      vmid,
      hostname: "docker-guest",
      template: stage.template,
      cores: 2,
      memory: 1024,
      disk: 4,
      network: Check.network(address),
      // A name nothing answers at once: the node runs no DNS server.
      nameservers: [stage.nodeAddress],
      features: { nesting: true },
    });
    const engine = yield* Guests.dockerHost("docker-host", { host: guest.host });
    return { host: engine.host };
  }).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "destroy"));

/** A container on the Docker host, deployed once the host is. */
const app = (stage: CheckStage) =>
  Effect.gen(function* () {
    const { host } = yield* dockerHost(stage);
    const target = yield* Guests.target("engine", address);
    const container = yield* Docker.Container("whoami", {
      context: target.context,
      image: yield* pinnedImage("whoami-image", whoamiImage, target),
      ports: [{ external: 8080, internal: 80 }],
      dnsSearch: ["."],
      start: true,
    });
    return { host, container: container.name };
  }).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "destroy"));

test.provider(
  "an Alpine guest takes only the run's certificates once set up through the node, and runs Docker",
  (stack) =>
    Effect.gen(function* () {
      const { stage, ssh } = yield* fixture;

      // Before its SSH server is set up nothing logs in: the guest exists only after this deploy.
      const set = yield* stack.deploy(dockerHost(stage));
      expect(set).toEqual({ host: address });

      // Logins go through the node with the run's certificate; the guest presents a host certificate for its name.
      const settings = yield* Check.sshdSettings({ ssh, address });
      expect(settings).toEqual(Check.certificatesOnly);
      // A key without a certificate is refused, though root's own `authorized_keys` lists it.
      const planted = yield* ssh.exec(
        stage.node,
        `set -e
key=$(mktemp -u)
ssh-keygen -q -t ed25519 -N '' -f "$key"
pct exec ${vmid} -- sh -c 'mkdir -p /root/.ssh && cat > /root/.ssh/authorized_keys' < "$key.pub"
ssh -i "$key" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null root@${address} true`,
      );
      expect(planted.stderr).toContain("Permission denied (publickey).");
      // Docker measures its containers' memory: the cgroup delegation worked.
      const cgroups = yield* ssh.run(address, "docker info --format '{{.MemoryLimit}}'");
      expect(Str.trim(cgroups)).toBe("true");

      // A container in it, deployed over the guest's SSH, answers through a port of the stage.
      const deployed = yield* stack.deploy(app(stage));
      const url = yield* stage.forward(address, 8080);
      const answer = yield* eventually(
        Process.run("curl", ["--silent", "--fail", "--max-time", "5", `http://${url}/`]),
        { container: stage.container },
      );
      expect(answer).toContain(`Hostname: `);
      expect(deployed.container).not.toBe("");

      // Nothing changed: the second plan is empty.
      const again = yield* stack.plan(app(stage));
      expect(Check.changes(again)).toEqual({});

      // The container goes first, while its engine still runs: the target names its host as a string, so nothing orders
      // them in one destroy (the lab's services are a stack of their own, removed before its guests').
      yield* stack.deploy(dockerHost(stage));
      yield* stack.destroy();
      const left = yield* ssh.exec(stage.node, `pct status ${vmid}`);
      expect(left.stderr).toContain(`lxc/${vmid}.conf' does not exist`);
    }),
);
