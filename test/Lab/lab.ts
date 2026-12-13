// The whole lab in the check stage (test/fixtures/ProxmoxVe.ts): the lab's guests on one Proxmox VE node, shrunk to
// fit its 8 GiB, then its services as stacks of their own in the plan's recovery order. OpenBao comes up alone;
// everything that reads a secret comes after it is opened and given a deploy token.
import * as Docker from "@alchemy.run/docker";
import { adopt } from "alchemy/AdoptPolicy";
import * as Output from "alchemy/Output";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Alerts from "../../src/Alerts/index.ts";
import * as Data from "../../src/Backups/Data.ts";
import * as Backups from "../../src/Backups/index.ts";
import * as Restic from "../../src/Backups/Restic.ts";
import * as Dns from "../../src/Dns/index.ts";
import * as Git from "../../src/Git/index.ts";
import * as Guests from "../../src/Guests/index.ts";
import * as Inventory from "../../src/Inventory.ts";
import { LabGuests, type LabGuest } from "../../src/Lab/index.ts";
import { Pdm, PdmAccess } from "../../src/Pdm/index.ts";
import * as Platform from "../../src/Platform/Contract.ts";
import * as Forgejo from "../../src/providers/Forgejo/index.ts";
import * as OpenBao from "../../src/providers/OpenBao/index.ts";
import * as Technitium from "../../src/providers/Technitium/index.ts";
import * as Proxy from "../../src/Proxy/index.ts";
import * as Secrets from "../../src/Secrets/index.ts";
import { Tailscale } from "../../src/Tailscale/index.ts";
import { type PinnedImage, pinnedImage, type Target } from "../../src/Target.ts";
import * as Acme from "../fixtures/Acme.ts";
import * as Headscale from "../fixtures/Headscale.ts";
import type * as Check from "../fixtures/ProxmoxVe.ts";

/**
 * The lab's guests, with the live vmids, on the stage's bridge, each MAC Proxmox VE's prefix and the vmid. Memory is
 * shrunk from the live sizes (in MiB: zoltan 8192, pdm 2048, engi 2048, ci 4096, deploy 2048, nas 1024, mantis
 * 6144, interloper 512) to what each needs with no load, so all of them run at once in the stage's VM.
 */
export const guests = {
  zoltan: {
    vmid: 2010,
    address: "10.0.2.110",
    mac: "BC:24:11:00:20:10",
    os: "alpine",
    memory: 1536,
    disk: 8,
    cores: 2,
    docker: true,
  },
  pdm: {
    vmid: 2011,
    address: "10.0.2.111",
    mac: "BC:24:11:00:20:11",
    os: "debian",
    memory: 512,
    disk: 4,
  },
  engi: {
    vmid: 2020,
    address: "10.0.2.120",
    mac: "BC:24:11:00:20:20",
    os: "alpine",
    memory: 512,
    disk: 4,
    docker: true,
  },
  ci: {
    vmid: 2030,
    address: "10.0.2.130",
    mac: "BC:24:11:00:20:30",
    os: "alpine",
    memory: 768,
    disk: 6,
    cores: 2,
    docker: true,
  },
  deploy: {
    vmid: 2031,
    address: "10.0.2.131",
    mac: "BC:24:11:00:20:31",
    os: "alpine",
    memory: 384,
    disk: 4,
    docker: true,
  },
  nas: {
    vmid: 2040,
    address: "10.0.2.140",
    mac: "BC:24:11:00:20:40",
    os: "alpine",
    memory: 256,
    disk: 2,
    // `tank`'s files dataset, a directory on the stage's node.
    bindMounts: [{ source: "/tank/files", path: "/srv/files" }],
  },
  mantis: {
    vmid: 2050,
    address: "10.0.2.150",
    mac: "BC:24:11:00:20:50",
    os: "alpine",
    memory: 384,
    disk: 4,
    docker: true,
  },
  interloper: {
    vmid: 105,
    address: "10.0.2.105",
    mac: "BC:24:11:00:01:05",
    os: "debian",
    memory: 384,
    disk: 2,
    devices: [{ path: "/dev/net/tun" }],
  },
} as const satisfies Readonly<Record<string, LabGuest>>;

export type GuestName = keyof typeof guests;

/** The first stack: every guest, reachable over SSH, Docker guests with their engine. */
export const labGuests = (stage: Check.CheckStage) =>
  LabGuests("guests", {
    node: stage.node,
    templates: { alpine: stage.template, debian: stage.debianTemplate },
    network: {
      bridge: "vmbr0",
      prefix: 24,
      gateway: "10.0.2.2",
      // The lab's DNS servers: guests ask only them (docs/plan.md).
      nameservers: [guests.zoltan.address, guests.engi.address],
    },
    guests,
  }).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "destroy"));

const Host = Schema.Struct({ address: Schema.String, host: Schema.String });
const HostsSchema = Schema.Struct(Record.map(guests, () => Host));

/** What the guests stack returns once deployed: each guest's SSH destination. */
export type Hosts = typeof HostsSchema.Type;

/** The guests stack's output, with every guest's there. */
export const hostsOf = (deployed: unknown) => Schema.decodeUnknownEffect(HostsSchema)(deployed);

/**
 * The second stack, what comes up before anything reads a secret (docs/plan.md, "Recovery order"): the restic
 * repository on the node's `tank`, a client on each machine with data (zoltan, engi), and OpenBao alone on zoltan,
 * backed up by zoltan's client. restic's password comes from outside OpenBao (sops in the lab), so this stack needs
 * nothing of it.
 */
export const labCore = (props: {
  readonly stage: Pick<Check.CheckStage, "node" | "nodeAddress" | "hostKey">;
  readonly hosts: Hosts;
  readonly resticPassword: Redacted.Redacted;
  readonly sealKey: Redacted.Redacted;
}) =>
  Effect.gen(function* () {
    const { stage, hosts } = props;
    const zoltanKey = yield* Restic.WriterKey("zoltan-backup-key");
    const engiKey = yield* Restic.WriterKey("engi-backup-key");
    const repository = yield* Restic.Repository("repository", {
      host: stage.node,
      hostKey: stage.hostKey,
      address: stage.nodeAddress,
      writers: { zoltan: zoltanKey.publicKey, engi: engiKey.publicKey },
      backup: Data.exempt("the backups themselves; off-site copies come later (docs/plan.md)"),
      // On `tank`, which outlives the guests and this stack: kept when the stack goes. A rebuild deploys with
      // adoption, takes it over and restores from it.
    }).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "retain"));
    const zoltan = yield* Guests.target("zoltan-engine", hosts.zoltan.host);
    const engi = yield* Guests.target("engi-engine", hosts.engi.host);
    // The first client makes the repository; the other opens it after.
    const zoltanBackups = yield* Restic.Client("zoltan-backups", {
      target: zoltan,
      repository,
      key: zoltanKey,
      password: props.resticPassword,
    });
    const engiBackups = yield* Restic.Client("engi-backups", {
      target: engi,
      repository: zoltanBackups.repository,
      key: engiKey,
      password: props.resticPassword,
    });

    const openbao = yield* Secrets.OpenBaoServer("openbao", {
      target: zoltan,
      sealKey: props.sealKey,
      apiAddress: `http://${guests.zoltan.address}:8200`,
      publish: 8200,
      backup: zoltanBackups,
    });
    return {
      repository: zoltanBackups.repository,
      backups: {
        zoltan: { directory: zoltanBackups.directory, ready: zoltanBackups.ready },
        engi: { directory: engiBackups.directory, ready: engiBackups.ready },
      },
      openbao: { url: openbao.url, directory: openbao.directory, host: openbao.host },
      jobs: { openbao: openbao.data.backup },
    };
  }).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "destroy"));

/** The job image both runners run jobs in. */
export const jobImage: PinnedImage = {
  name: "docker.io/library/buildpack-deps",
  tag: "trixie-curl@sha256:7b0be211f92be19e2698686857d77f3e2aaab4e61c5a7ad1b2c38d99032e4be0",
};

/** The lab's names in this stage: under `.test`, which nothing outside answers. */
export const domains = { public: "example.test", lan: "lab.example.test" } as const;
/** The Technitium cluster's domain, which never changes once made. */
export const dnsDomain = "dns.lab.example.test";
/** The repository the deploy runner and CI's deploy login are for. */
export const repository = { owner: "infra", name: "lab" } as const;
/** The audience jobs ask their ID token for. */
export const audience = `https://bao.${domains.lan}`;

/** What `labCore` returned, once deployed. */
export interface Core {
  readonly repository: Restic.Repository;
  readonly backups: {
    readonly [W in "zoltan" | "engi"]: { readonly directory: string; readonly ready: string };
  };
  readonly openbao: { readonly directory: string; readonly host: string };
}

/** A backup job as a deploy returns it, settled: what `Restic.snapshots` and `restore` take. */
export const jobOf = (declared: unknown) =>
  Schema.decodeUnknownEffect(
    Schema.Struct({ name: Schema.String, host: Schema.String, directory: Schema.String }),
  )(declared);

export interface ServicesProps {
  readonly stage: Pick<Check.CheckStage, "node" | "nodeAddress" | "fingerprint">;
  readonly hosts: Hosts;
  readonly core: Core;
  readonly tls: {
    readonly forgejo: Git.ForgejoTls;
    /** Each DNS server's web certificate, PKCS#12 without a password, in base64. */
    readonly technitium: { readonly zoltan: Redacted.Redacted; readonly engi: Redacted.Redacted };
    /** The apps' proxy's certificate on mantis, for `appsProxyName`, and the CA zoltan's Traefik trusts for it. */
    readonly appsProxy: Proxy.AppsProxyTls & { readonly ca: string };
  };
  readonly technitiumPassword: Redacted.Redacted;
  readonly sambaPassword: Redacted.Redacted;
  readonly pdmRootPasswordHash: Redacted.Redacted;
  readonly bouncerKey: Redacted.Redacted;
  readonly pebbleCa: string;
  /** interloper's login to the control plane: Headscale's here (`labStandIns`). */
  readonly tailscale: { readonly authKey: Redacted.Redacted; readonly loginServer: string };
  /** Where the node's disk alerts go: the stand-in webhook on the node (test/fixtures/Webhook.ts). */
  readonly discordWebhook: Redacted.Redacted;
}

/** The tunnel's private network on zoltan, as the lab's `cloudflare_ingress`. */
export const ingress = {
  subnet: "172.31.255.0/29",
  connector: "172.31.255.2",
  proxy: "172.31.255.3",
};
/** Cloudflare's edge for the tunnel's connector: an address that answers nothing, as the stage has no way out. */
export const tunnelEdge = ["192.0.2.1:7844"];
/** interloper's tag, and the routes it offers the tailnet: the lab's network. */
export const tailnet = { tag: "tag:interloper", routes: ["10.0.2.0/24"] } as const;
/** The name zoltan's Traefik asks the apps' proxy for: what its certificate is for. */
export const appsProxyName = "mantis";
/** A public app on mantis, standing in for the owner's: whoami, answering with the request it got. */
export const shop = { name: "shop", port: 80 } as const;
const whoami: PinnedImage = {
  name: "docker.io/traefik/whoami",
  tag: "v1.12.0@sha256:c4717a8d1f0134a7444e24f881160e033991f23027c6c5a9a3f8fd22e70d1d44",
};

/** Where Headscale is published on zoltan: Traefik holds 443. */
export const headscalePort = 8443;

/**
 * Stand-ins for what the lab reaches outside itself, before the services that use them: Headscale on zoltan for
 * Tailscale's control plane. (Cloudflare's API is a fake on this computer; the Discord webhook a script on the node.)
 */
export const labStandIns = (props: {
  readonly hosts: Hosts;
  readonly tls: { readonly certificate: string; readonly key: Redacted.Redacted };
}) =>
  Effect.gen(function* () {
    const zoltan = yield* Guests.target("zoltan-engine", props.hosts.zoltan.host);
    const headscale = yield* Headscale.OnTarget({
      target: zoltan,
      serverUrl: `https://${guests.zoltan.address}:${headscalePort}`,
      port: headscalePort,
      tls: props.tls,
      tag: tailnet.tag,
      routes: tailnet.routes,
    });
    return { headscale: headscale.name };
  }).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "destroy"));

/**
 * The third stack, once OpenBao is open and the stack has a deploy token for it: what is kept in OpenBao, the DNS
 * cluster, the proxy with Pebble for ACME, Forgejo with its runners and CI's login, Samba and PDM. Each backup goes to
 * its machine's client from `labCore`.
 */
export const labServices = (props: ServicesProps) =>
  Effect.gen(function* () {
    const { hosts, core } = props;
    const zoltan = yield* Guests.target("zoltan-engine", hosts.zoltan.host);
    const engi = yield* Guests.target("engi-engine", hosts.engi.host);
    const ci = yield* Guests.target("ci-engine", hosts.ci.host);
    const deploy = yield* Guests.target("deploy-engine", hosts.deploy.host);
    const mantis = yield* Guests.target("mantis-engine", hosts.mantis.host);
    /** A machine's restic client, as `labCore` made it. */
    const backups = (name: "zoltan" | "engi", target: Target): Restic.Client => ({
      target,
      directory: core.backups[name].directory,
      ready: core.backups[name].ready,
      repository: core.repository,
    });

    // What is kept in OpenBao: the kv engine services' secrets are in, and the backup's login.
    const approle = yield* OpenBao.AuthMethod("approle", { path: "approle", type: "approle" });
    const kv = yield* OpenBao.SecretsMount("kv", { path: "kv", type: "kv-v2" });
    yield* Secrets.BackupLogin("openbao-backup-login", {
      server: core.openbao,
      mount: approle.path,
    });

    // DNS: a server on zoltan and on engi, the cluster over them.
    const dnsZoltan = yield* Dns.TechnitiumServer("dns-zoltan", {
      target: zoltan,
      name: "zoltan",
      domain: dnsDomain,
      address: guests.zoltan.address,
      adminPassword: props.technitiumPassword,
      certificate: props.tls.technitium.zoltan,
      backup: Data.backedUp({ client: backups("zoltan", zoltan) }),
    });
    const dnsEngi = yield* Dns.TechnitiumServer("dns-engi", {
      target: engi,
      name: "engi",
      domain: dnsDomain,
      address: guests.engi.address,
      adminPassword: props.technitiumPassword,
      certificate: props.tls.technitium.engi,
      backup: Data.backedUp({ client: backups("engi", engi) }),
    });
    const cluster = yield* Technitium.Cluster("dns", {
      domain: dnsDomain,
      nodes: [dnsZoltan.node, dnsEngi.node],
    });
    yield* Technitium.Zone("lan-zone", { cluster, name: domains.lan, type: "Primary" });

    // The public apps' proxy on mantis, and an app on it with the Platform's route labels.
    const appsProxy = yield* Proxy.AppsProxy("apps-proxy", {
      target: mantis,
      tls: props.tls.appsProxy,
      front: guests.zoltan.address,
    });
    /** The Platform's outputs at this stage, as an app's labels take them. */
    const platform = (network: string): Platform.Outputs => ({
      docker: `host=ssh://root@${guests.mantis.address}`,
      network,
      domain: domains.public,
      scheme: "https",
      router: appsProxy.router,
      secrets: { address: `http://${guests.zoltan.address}:8200`, path: "kv/data/apps" },
    });
    yield* Docker.Container("shop", {
      context: mantis.context,
      image: yield* pinnedImage("shop-image", whoami, mantis),
      networks: [{ name: appsProxy.network }],
      labels: appsProxy.network.pipe(
        Output.map((network) => Platform.routeLabels(platform(network), shop.name, shop.port)),
      ),
      restart: "unless-stopped",
      dnsSearch: ["."],
      start: true,
    });

    // The proxy: Cloudflare's edge and its tunnel, CrowdSec, Traefik, and Pebble for its certificates. zoltan lists
    // each public app's name, forwarded to mantis's proxy over HTTPS, trusting only its CA.
    const inventory = Inventory.make({
      domains,
      hosts: {
        zoltan: { address: guests.zoltan.address },
        mantis: { address: guests.mantis.address },
      },
      backends: {
        openbao: { host: "zoltan", port: 8200 },
        apps: {
          host: "mantis",
          port: 443,
          tls: { serverName: appsProxyName, ca: props.tls.appsProxy.ca },
        },
      },
      routes: {
        bao: { backend: "openbao", exposure: "lan" },
        [shop.name]: { backend: "apps", exposure: "public" },
      },
    });
    const edge = yield* Proxy.Edge("edge", {
      inventory,
      zone: domains.public,
      tunnel: "lab",
      origin: ingress.proxy,
    });
    const pebble = yield* Acme.Pebble(zoltan);
    const crowdsec = yield* Proxy.CrowdSec("crowdsec", {
      target: zoltan,
      bouncerKey: props.bouncerKey,
      offline: true,
    });
    const traefik = yield* Proxy.Traefik("traefik", {
      target: zoltan,
      inventory,
      acme: Acme.acme({ ca: props.pebbleCa, email: `admin@${domains.public}` }),
      crowdsec: crowdsec.bouncer,
      networks: [pebble.network],
      tunnel: { token: edge.tunnel.token, ...ingress, edge: tunnelEdge },
    });

    // Remote access: interloper, a tagged node offering the lab's network and an exit.
    yield* Tailscale("interloper", {
      guest: { host: hosts.interloper.host },
      hostname: "interloper",
      authKey: props.tailscale.authKey,
      tags: [tailnet.tag],
      routes: tailnet.routes,
      exitNode: true,
      loginServer: props.tailscale.loginServer,
    });

    // The node's disks: SMART and ZFS events, to Discord. The node is a Proxmox VE install, not something the stack
    // made: what it already has (its installer puts curl there by hand) is taken over. Removing a package another
    // needs leaves it installed.
    const node = { host: props.stage.node };
    const discord = yield* Alerts.Discord("discord", {
      target: node,
      webhook: props.discordWebhook,
    }).pipe(adopt(true));
    yield* Alerts.DiskAlerts("disks", { target: node, discord, zfs: true }).pipe(adopt(true));

    // Git: Forgejo on zoltan, a runner for checks on ci and one for deploys on deploy, CI's OpenBao login.
    const forgejo = yield* Git.Forgejo("forgejo", {
      target: zoltan,
      url: `https://${guests.zoltan.address}:3000/`,
      tls: props.tls.forgejo,
      secrets: { mount: kv.path, path: "services/forgejo" },
      admin: { username: repository.owner, email: `${repository.owner}@${domains.public}` },
      backup: backups("zoltan", zoltan),
    });
    const repo = yield* Forgejo.Repository("lab-repository", {
      forgejo: forgejo.connection,
      owner: repository.owner,
      name: repository.name,
      description: "The lab's code",
    });
    const forgejoRef = { connection: forgejo.connection, url: forgejo.url, ca: forgejo.ca };
    yield* Git.ForgejoRunner("check-runner", {
      target: ci,
      forgejo: forgejoRef,
      scope: { kind: "instance" },
      name: "check",
      labels: { check: jobImage },
    });
    yield* Git.ForgejoRunner("deploy-runner", {
      target: deploy,
      forgejo: forgejoRef,
      scope: { kind: "repository", owner: repo.owner, repository: repo.name },
      name: "deploy",
      labels: { deploy: jobImage },
    });
    const deployPolicy = yield* OpenBao.Policy("ci-deploy-policy", {
      name: "ci-deploy",
      policy: `path "kv/data/ci/deploy/*" {\n  capabilities = ["read"]\n}\n`,
    });
    yield* Git.CiLogin("ci-login", {
      forgejo,
      audience,
      roles: {
        "ci-deploy": {
          repository: {
            fullName: Output.interpolate`${repo.owner}/${repo.name}`,
            id: repo.id,
          },
          ref: "refs/heads/main",
          events: ["push", "workflow_dispatch"],
          sourceAddresses: [`${guests.deploy.address}/32`],
          policies: [deployPolicy.name],
        },
      },
    });

    // Storage: Samba on nas, its share in `tank`'s files dataset, which nas bind-mounts.
    yield* Backups.Samba("samba", {
      guest: { host: hosts.nas.host },
      node: props.stage.node,
      idOffset: 100_000,
      dataset: { node: "/tank/files", guest: "/srv/files" },
      users: { wojtek: { uid: 1000, password: props.sambaPassword } },
      shares: { files: { folder: "wojtek", user: "wojtek" } },
      backup: Data.exempt(
        "on tank, the pool that holds the backups: a copy there protects nothing; ZFS snapshots cover mistakes",
      ),
      // The share folders are on `tank`, which outlives the guests and this stack, as the repository does.
    }).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "retain"));

    // PDM, with a token of its own on the node.
    const access = yield* PdmAccess("node-access");
    yield* Pdm("pdm", {
      guest: { host: hosts.pdm.host },
      rootPasswordHash: props.pdmRootPasswordHash,
      machines: {
        [props.stage.node]: {
          address: props.stage.nodeAddress,
          fingerprint: props.stage.fingerprint,
          token: access,
        },
      },
    });

    return {
      forgejo: forgejo.url,
      traefik: traefik.container.name,
      primary: cluster.primaryUrl,
      repository: repo.id,
      jobs: {
        forgejo: forgejo.data.backup,
        dnsZoltan: dnsZoltan.data.backup,
        dnsEngi: dnsEngi.data.backup,
      },
    };
  }).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "destroy"));
