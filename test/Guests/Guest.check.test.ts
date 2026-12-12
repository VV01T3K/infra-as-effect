/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// Guests on Proxmox VE in QEMU (test/fixtures/ProxmoxVe.ts), set up as the lab's are: an Alpine Docker host and a
// Debian guest, each logged in to with the run's certificates only after its SSH server was set up through the node.
import { expect } from "bun:test";
import * as Docker from "@alchemy.run/docker";
import { DockerEnvironment } from "@alchemy.run/docker/Docker";
import * as Test from "@alchemy.run/test/Bun";
import * as PveApi from "@distilled.cloud/proxmox";
import * as Plan from "alchemy/Plan";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Str from "effect/String";
import * as Guests from "../../src/Guests/index.ts";
import * as Process from "../../src/lib/Process.ts";
import { CertificateAuthority } from "../../src/lib/Ssh/CertificateAuthority.ts";
import { makeIdentity, type Options, SshClient } from "../../src/lib/Ssh/SshClient.ts";
import * as DockerSsh from "../../src/providers/Docker/index.ts";
import * as Host from "../../src/providers/Host/index.ts";
import * as Proxmox from "../../src/providers/Proxmox/index.ts";
import { type PinnedImage, pinnedImage } from "../../src/Target.ts";
import { eventually } from "../fixtures/Docker.ts";
import * as Check from "../fixtures/ProxmoxVe.ts";

const whoami: PinnedImage = {
  name: "docker.io/traefik/whoami",
  tag: "v1.12.0@sha256:c4717a8d1f0134a7444e24f881160e033991f23027c6c5a9a3f8fd22e70d1d44",
};

const login = Deferred.makeUnsafe<Options>();
const ca = Deferred.makeUnsafe<CertificateAuthority["Service"]>();
const pve = Deferred.makeUnsafe<Check.CheckStage>();
const dockerConfig = Deferred.makeUnsafe<string>();

const { test, beforeAll } = Test.make({
  providers: Layer.mergeAll(
    Proxmox.providers(),
    Proxmox.sshProviders(),
    Host.providers(),
    DockerSsh.providers(),
  ).pipe(
    Layer.provide(
      Layer.effect(SshClient, Deferred.await(login).pipe(Effect.flatMap(SshClient.make))),
    ),
    Layer.provide(Layer.effect(CertificateAuthority, Deferred.await(ca))),
    Layer.provide(
      Layer.mergeAll(
        Layer.effect(
          PveApi.Credentials,
          Deferred.await(pve).pipe(
            Effect.map((stage) =>
              Effect.succeed({
                endpoint: `${stage.url}/api2/json`,
                tokenId: Redacted.make(stage.tokenId),
                tokenSecret: stage.tokenSecret,
              }),
            ),
          ),
        ),
        Layer.effect(
          FetchHttpClient.RequestInit,
          Deferred.await(pve).pipe(Effect.map(Check.requestInit)),
        ),
        Layer.effect(
          DockerEnvironment,
          Deferred.await(dockerConfig).pipe(
            Effect.map((directory) => ({ DOCKER_CONFIG: directory })),
          ),
        ),
      ),
    ),
    Layer.orDie,
  ),
});

const fixture = beforeAll(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stage = yield* Check.stage("guests");
    const authority = yield* CertificateAuthority.makeLocal;
    const reach = yield* stage.trust(authority);
    const identity = yield* makeIdentity({ principals: ["root"], validity: "2 hours" }).pipe(
      Effect.provideService(CertificateAuthority, authority),
    );
    const options: Options = { identity, user: "root", ...reach };
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "iae-guests-test-" });
    const config = path.join(directory, "docker");
    yield* fs.makeDirectory(config);
    yield* Deferred.succeed(dockerConfig, config);
    yield* Deferred.succeed(ca, authority);
    yield* Deferred.succeed(pve, stage);
    yield* Deferred.succeed(login, options);
    const ssh = yield* SshClient.make(options);
    return { stage, ssh };
  }),
  { timeout: 60 * 60_000 },
);

const alpine = { vmid: 300, address: "10.0.2.30" };
const debian = { vmid: 301, address: "10.0.2.31" };

/** A guest's network: the node's bridge, on QEMU's user network. */
const network = (address: string) => ({
  bridge: "vmbr0",
  address: `${address}/24`,
  gateway: "10.0.2.2",
});

/** The guests, and the Docker host set up in the Alpine one. */
const guests = (stage: Check.CheckStage, debianMemory = 512) =>
  Effect.gen(function* () {
    const docker = yield* Guests.lxc("docker", {
      machine: stage.node,
      names: [alpine.address, "docker-guest"],
      node: stage.node,
      vmid: alpine.vmid,
      hostname: "docker-guest",
      template: stage.template,
      cores: 2,
      memory: 1024,
      disk: 4,
      network: network(alpine.address),
      // A name nothing answers at once: the node runs no DNS server.
      nameservers: [stage.nodeAddress],
      features: { nesting: true },
    });
    const engine = yield* Guests.dockerHost("docker-host", { host: docker.host });
    const plain = yield* Guests.lxc("plain", {
      machine: stage.node,
      names: [debian.address],
      node: stage.node,
      vmid: debian.vmid,
      hostname: "debian-guest",
      template: stage.debianTemplate,
      // apt is killed at 256 MB.
      memory: debianMemory,
      disk: 2,
      network: network(debian.address),
      nameservers: [stage.nodeAddress],
    });
    // From the template's package cache: the VM has no way out.
    const tools = yield* Host.Package("smartmontools", { host: plain.host, name: "smartmontools" });
    return { docker: engine.host, debian: tools.host };
  }).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "destroy"));

/** A container on the Docker host, deployed once the host is. */
const app = (stage: Check.CheckStage, debianMemory?: number) =>
  Effect.gen(function* () {
    const set = yield* guests(stage, debianMemory);
    const target = yield* Guests.target("engine", alpine.address);
    const container = yield* Docker.Container("whoami", {
      context: target.context,
      image: yield* pinnedImage("whoami-image", whoami, target),
      ports: [{ external: 8080, internal: 80 }],
      dnsSearch: ["."],
      start: true,
    });
    return { ...set, container: container.name };
  }).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "destroy"));

/** The resources a plan changes, with what it does to each. */
const changes = (plan: Plan.Plan) =>
  Record.fromEntries(
    Arr.flatMap(Plan.describePlan(plan).resources, (row) =>
      row.action === "noop" ? [] : [[row.logicalId, row.action] as const],
    ),
  );

test.provider(
  "guests made through the API take only the run's certificates once set up through the node, an Alpine one runs Docker, and nothing is left",
  (stack) =>
    Effect.gen(function* () {
      const { stage, ssh } = yield* fixture;

      // Before their SSH server is set up nothing logs in: the guests exist only after this deploy.
      const set = yield* stack.deploy(guests(stage));
      expect(set).toEqual({ docker: alpine.address, debian: debian.address });

      // Logins go through the node with the run's certificate; each guest presents a host certificate for its name.
      const release = yield* ssh.run(debian.address, "cat /etc/debian_version");
      expect(release).toStartWith("13.");
      const settings = yield* ssh.run(
        alpine.address,
        "sshd -T | grep -E '^(maxsessions|passwordauthentication|trustedusercakeys) '",
      );
      expect(Str.split(Str.trim(settings), "\n")).toEqual([
        "maxsessions 64",
        "passwordauthentication no",
        "trustedusercakeys /etc/ssh/infra-as-effect-user-ca.pub",
      ]);
      // Docker measures its containers' memory: the cgroup delegation worked.
      const cgroups = yield* ssh.run(alpine.address, "docker info --format '{{.MemoryLimit}}'");
      expect(Str.trim(cgroups)).toBe("true");

      // A container in it, deployed over the guest's SSH, answers through a port of the stage.
      const deployed = yield* stack.deploy(app(stage));
      const url = yield* stage.forward(alpine.address, 8080);
      const answer = yield* eventually(
        Process.run("curl", ["--silent", "--fail", "--max-time", "5", `http://${url}/`]),
      );
      expect(answer).toContain(`Hostname: `);
      expect(deployed.container).not.toBe("");

      // Nothing changed: the second plan is empty.
      const again = yield* stack.plan(app(stage));
      expect(changes(again)).toEqual({});

      // sshd stopped by hand is set up again.
      yield* ssh.run(stage.node, `pct exec ${debian.vmid} -- systemctl stop ssh`);
      const stoppedSshd = yield* stack.plan(app(stage));
      expect(changes(stoppedSshd)).toMatchObject({ ssh: "update" });
      yield* stack.deploy(app(stage));
      // A guest stopped by hand plans its start, and its SSH setup after it, rather than failing to look inside.
      yield* ssh.run(stage.node, `pct stop ${debian.vmid}`);
      const stopped = yield* stack.plan(app(stage));
      expect(changes(stopped)).toMatchObject({ guest: "update", ssh: "update" });
      yield* stack.deploy(app(stage));
      const back = yield* ssh.run(debian.address, "systemctl is-active ssh");
      expect(Str.trim(back)).toBe("active");
      // A change to a guest sets its SSH server up after it, so what logs in waits for the guest.
      const resized = yield* stack.plan(app(stage, 640));
      expect(changes(resized)).toMatchObject({ guest: "update", ssh: "update" });

      // The container goes first, while its engine still runs: the target names its host as a string, so nothing orders
      // them in one destroy (the lab's services are a stack of their own, removed before its guests').
      yield* stack.deploy(guests(stage));
      yield* stack.destroy();
      const left = yield* ssh.exec(
        stage.node,
        `pct status ${alpine.vmid}; pct status ${debian.vmid}`,
      );
      expect(left.stderr).toContain("does not exist");
    }),
  { timeout: 30 * 60_000 },
);
