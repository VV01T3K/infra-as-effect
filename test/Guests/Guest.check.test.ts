/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// Guests on Proxmox VE in QEMU (test/fixtures/ProxmoxVe.ts), set up as the lab's are: an Alpine Docker host and a
// Debian guest, each logged in to with the run's certificates only after its SSH server was set up through the node.
import { expect } from "bun:test";
import * as Docker from "@alchemy.run/docker";
import { DockerEnvironment } from "@alchemy.run/docker/Docker";
import * as Test from "@alchemy.run/test/Bun";
import * as PveApi from "@distilled.cloud/proxmox";
import { adopt } from "alchemy/AdoptPolicy";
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
import * as Ref from "effect/Ref";
import * as Str from "effect/String";
import * as Guests from "../../src/Guests/index.ts";
import { MachineTrust } from "../../src/Lab/MachineTrust.ts";
import * as Process from "../../src/lib/Process.ts";
import { CertificateAuthority } from "../../src/lib/Ssh/CertificateAuthority.ts";
import {
  makeIdentity,
  type Options,
  postQuantumKex,
  SshClient,
} from "../../src/lib/Ssh/SshClient.ts";
import * as DockerSsh from "../../src/providers/Docker/index.ts";
import * as Host from "../../src/providers/Host/index.ts";
import * as Proxmox from "../../src/providers/Proxmox/index.ts";
import { pinnedImage } from "../../src/Target.ts";
import { eventually, whoamiImage } from "../fixtures/Docker.ts";
import * as Check from "../fixtures/ProxmoxVe.ts";

const whoami = whoamiImage;

const client = Deferred.makeUnsafe<SshClient["Service"]>();
const ca = Deferred.makeUnsafe<CertificateAuthority["Service"]>();

/** The SHA256 fingerprint of an OpenSSH public key, as `ssh-keygen -L` names a certificate's signer. */
const fingerprint = (publicKey: string) =>
  Process.run("ssh-keygen", ["-l", "-f", "-"], { stdin: publicKey }).pipe(
    Effect.map((line) => Arr.getUnsafe(Str.split(line, " "), 1)),
  );

/** An SSH client that runs through whichever `current` holds: the test swaps it with the CA. */
const switchableSsh = (current: Ref.Ref<SshClient["Service"]>): SshClient["Service"] => ({
  get config() {
    return Ref.getUnsafe(current).config;
  },
  exec: (host, script, options) =>
    Ref.get(current).pipe(Effect.flatMap((ssh) => ssh.exec(host, script, options))),
  run: (host, script, options) =>
    Ref.get(current).pipe(Effect.flatMap((ssh) => ssh.run(host, script, options))),
});

/**
 * A CA that signs with whichever `current` holds: the test swaps the run's for another, as the live bootstrap swaps
 * its temporary CA for OpenBao's (docs/decisions.md, "Bootstrap").
 */
const switchable = (
  current: Ref.Ref<CertificateAuthority["Service"]>,
): CertificateAuthority["Service"] => ({
  get userCaPublicKey() {
    return Ref.getUnsafe(current).userCaPublicKey;
  },
  get hostCaPublicKey() {
    return Ref.getUnsafe(current).hostCaPublicKey;
  },
  signUserKey: (request) =>
    Ref.get(current).pipe(Effect.flatMap((authority) => authority.signUserKey(request))),
  signHostKey: (request) =>
    Ref.get(current).pipe(Effect.flatMap((authority) => authority.signHostKey(request))),
});
const pve = Deferred.makeUnsafe<Check.CheckStage>();
const dockerConfig = Deferred.makeUnsafe<string>();

const { test, beforeAll } = Test.make({
  providers: Layer.mergeAll(
    Proxmox.providers(),
    Proxmox.sshProviders(),
    Host.providers(),
    DockerSsh.providers(),
  ).pipe(
    Layer.provide(client.pipe(Deferred.await, Layer.effect(SshClient))),
    Layer.provide(ca.pipe(Deferred.await, Layer.effect(CertificateAuthority))),
    Layer.provide(
      Layer.mergeAll(
        pve.pipe(
          Deferred.await,
          Effect.map((stage) =>
            Effect.succeed({
              endpoint: `${stage.url}/api2/json`,
              tokenId: Redacted.make(stage.tokenId),
              tokenSecret: stage.tokenSecret,
            }),
          ),
          Layer.effect(PveApi.Credentials),
        ),
        pve.pipe(
          Deferred.await,
          Effect.map(Check.requestInit),
          Layer.effect(FetchHttpClient.RequestInit),
        ),
        dockerConfig.pipe(
          Deferred.await,
          Effect.map((directory) => ({ DOCKER_CONFIG: directory })),
          Layer.effect(DockerEnvironment),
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
    const current = Ref.makeUnsafe(authority);
    yield* Deferred.succeed(ca, switchable(current));
    const next = yield* CertificateAuthority.makeLocal;
    yield* Deferred.succeed(pve, stage);
    const ssh = yield* SshClient.make(options);
    const clients = Ref.makeUnsafe(ssh);
    yield* Deferred.succeed(client, switchableSsh(clients));
    /**
     * From here on `next` is the CA: the node trusts it, and the providers sign with it and log in with a client it
     * certified, as a deploy after the live switch does. Returns that client.
     */
    const switchCa = Effect.gen(function* () {
      const nextReach = yield* stage.trust(next);
      const nextIdentity = yield* makeIdentity({ principals: ["root"], validity: "2 hours" }).pipe(
        Effect.provideService(CertificateAuthority, next),
      );
      const rotated = yield* SshClient.make({ identity: nextIdentity, user: "root", ...nextReach });
      yield* Ref.set(current, next);
      yield* Ref.set(clients, rotated);
      return { rotated, reach: nextReach };
    });
    return { stage, ssh, next, switchCa };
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
const guests = (stage: Check.CheckStage, debianMemory = 512, nameserver = stage.nodeAddress) =>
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
      nameservers: [nameserver],
      // A change of its DNS servers reaches it at once; the Debian guest keeps the default and restarts for one.
      liveDns: true,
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
      nameservers: [nameserver],
    });
    // Installed through the check stage's caching package mirror (no general way out).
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
      const { stage, ssh, next, switchCa } = yield* fixture;

      // Before their SSH server is set up nothing logs in: the guests exist only after this deploy.
      const set = yield* stack.deploy(guests(stage));
      expect(set).toEqual({ docker: alpine.address, debian: debian.address });

      // Logins go through the node with the run's certificate; each guest presents a host certificate for its name.
      const release = yield* ssh.run(debian.address, "cat /etc/debian_version");
      expect(release).toStartWith("13.");
      const settings = yield* ssh.run(
        alpine.address,
        "sshd -T | grep -E '^(kexalgorithms|maxsessions|passwordauthentication|trustedusercakeys) ' | sort",
      );
      expect(Str.split(Str.trim(settings), "\n")).toEqual([
        `kexalgorithms ${postQuantumKex}`,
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

      // Another DNS server: the guest with `liveDns` takes it at once, without a restart, as the first build's public
      // DNS gives way to the lab's own; the other restarts for it, as before.
      const started = (vmid: number) =>
        ssh.run(stage.node, `pct exec ${vmid} -- stat -c %Y /proc/1`).pipe(Effect.map(Str.trim));
      const resolvers = (vmid: number) =>
        ssh
          .run(stage.node, `pct exec ${vmid} -- grep ^nameserver /etc/resolv.conf`)
          .pipe(Effect.map(Str.trim));
      const before = yield* Effect.forEach([alpine.vmid, debian.vmid], started, {
        concurrency: 1,
      });
      yield* stack.deploy(guests(stage, 512, "10.0.2.99"));
      const after = yield* Effect.forEach([alpine.vmid, debian.vmid], started, {
        concurrency: 1,
      });
      const servers = yield* Effect.forEach([alpine.vmid, debian.vmid], resolvers, {
        concurrency: 1,
      });
      expect(servers).toEqual(["nameserver 10.0.2.99", "nameserver 10.0.2.99"]);
      expect(Arr.getUnsafe(after, 0)).toBe(Arr.getUnsafe(before, 0));
      expect(Arr.getUnsafe(after, 1)).not.toBe(Arr.getUnsafe(before, 1));
      const settled = yield* stack.plan(guests(stage, 512, "10.0.2.99"));
      expect(changes(settled)).toEqual({});
      yield* stack.deploy(guests(stage));

      // The CA changes, as the live bootstrap's temporary one gives way to OpenBao's: the next deploy signs every guest
      // again, and each trusts only the new CA for logins and presents a host certificate from it, which the new
      // client checks.
      yield* Effect.gen(function* () {
        const { rotated, reach } = yield* switchCa;
        yield* stack.deploy(guests(stage));
        const hostCa = yield* fingerprint(next.hostCaPublicKey);
        for (const guest of [alpine, debian]) {
          const trusted = yield* rotated.run(
            guest.address,
            "cat /etc/ssh/infra-as-effect-user-ca.pub",
          );
          expect(Str.trim(trusted)).toBe(next.userCaPublicKey);
          const certificate = yield* rotated.run(
            guest.address,
            "ssh-keygen -L -f /etc/ssh/ssh_host_ed25519_key-cert.pub",
          );
          expect(certificate).toContain(`Signing CA: ED25519 ${hostCa}`);
        }
        yield* stack.destroy();
        const left = yield* rotated.exec(
          stage.node,
          `pct status ${alpine.vmid}; pct status ${debian.vmid}`,
        );
        expect(left.stderr).toContain("does not exist");

        // The node moves on to OpenBao's CA, a third one here, through `MachineTrust`: it takes over the file the
        // owner's script made (the stage's `trust` runs it). Then the third CA's certificates log in as root and the
        // one before's are refused.
        const third = yield* CertificateAuthority.makeLocal;
        const trust = yield* stack.deploy(
          MachineTrust("node-trust", {
            host: stage.node,
            userCaPublicKey: third.userCaPublicKey,
          }).pipe(adopt(true)),
        );
        expect(trust.userCaPublicKey).toBe(third.userCaPublicKey);
        const loginWith = (authority: CertificateAuthority["Service"]) =>
          Effect.gen(function* () {
            const identity = yield* makeIdentity({ principals: ["root"], validity: "10 minutes" });
            const fresh = yield* SshClient.make({ identity, user: "root", ...reach });
            return yield* fresh.run(stage.node, "hostname");
          }).pipe(Effect.provideService(CertificateAuthority, authority), Effect.scoped);
        const hostname = yield* loginWith(third);
        expect(Str.trim(hostname)).toBe(stage.node);
        const refused = yield* Effect.flip(loginWith(next));
        expect(refused.message).toContain("Permission denied (publickey");
        // Taken over and settled: nothing to change.
        const unchanged = yield* stack.plan(
          MachineTrust("node-trust", {
            host: stage.node,
            userCaPublicKey: third.userCaPublicKey,
          }).pipe(adopt(true)),
        );
        expect(changes(unchanged)).toEqual({});
      }).pipe(Effect.scoped);
    }),
  { timeout: 30 * 60_000 },
);
