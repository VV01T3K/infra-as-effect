import { adopt } from "alchemy/AdoptPolicy";
import * as Namespace from "alchemy/Namespace";
import * as Output from "alchemy/Output";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Data from "../Backups/Data.ts";
import type * as Restic from "../Backups/Restic.ts";
import { LabDns, TechnitiumServer } from "../Dns/index.ts";
import type * as Inventory from "../Inventory.ts";
import * as OpenBao from "../providers/OpenBao/index.ts";
import * as Technitium from "../providers/Technitium/index.ts";
import { type AccessOutput, mounts, serviceCertificate } from "./Access.ts";

/** Where in the kv engine the DNS administrator's password is. */
const secretPath = "services/technitium";

export interface DnsServer {
  /** Its name in the cluster: its certificate is for `<name>.<domain>`. */
  readonly name: string;
  readonly address: string;
  /** Its machine's restic client: the server runs on the same machine. */
  readonly backups: Restic.Client;
}

export interface DnsProps<
  HostName extends string,
  BackendName extends string,
  RouteName extends string,
> {
  /** The cluster's own domain, which never changes once made. */
  readonly domain: string;
  /** One server per machine; the first starts the cluster. */
  readonly servers: ReadonlyArray<DnsServer>;
  /** What `Access` returned, once deployed. */
  readonly access: AccessOutput;
  readonly inventory: Inventory.Checked<HostName, BackendName, RouteName>;
  /** The host whose Traefik serves every route. */
  readonly proxy: NoInfer<HostName>;
  readonly blocklists: ReadonlyArray<string>;
  /** Domains answered whatever blocklist has them. */
  readonly allowed: ReadonlyArray<string>;
}

/**
 * The lab's DNS: a Technitium server on each machine, the cluster over them, every name of the inventory, and what it
 * blocks. The administrator's password is made in OpenBao, where `dnsCredentials` reads it.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const Dns = <HostName extends string, BackendName extends string, RouteName extends string>(
  id: string,
  props: DnsProps<HostName, BackendName, RouteName>,
) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const { access, domain } = props;
      // Kept when it is there: OpenBao's backup brings it back before this stack.
      const secrets = yield* OpenBao.GeneratedSecret("secrets", {
        mount: access.kv,
        path: secretPath,
        keys: { adminPassword: {} },
      }).pipe(adopt(true));
      const adminPassword = secrets.values.pipe(
        Output.mapEffect((values) =>
          Effect.fromNullishOr(values["adminPassword"]).pipe(Effect.orDie),
        ),
      );
      const servers = yield* Effect.forEach(
        props.servers,
        ({ name, address, backups }) =>
          Effect.gen(function* () {
            const certificate = yield* serviceCertificate(`${name}-certificate`, {
              issuer: access.certificates,
              names: [`${name}.${domain}`],
              addresses: [address],
            });
            const server = yield* TechnitiumServer(name, {
              target: backups.target,
              name,
              domain,
              address,
              adminPassword,
              certificate: certificate.pfx,
              backup: Data.backedUp({ client: backups }),
            });
            return { name, node: server.node, backup: server.data.backup };
          }),
        { concurrency: 1 },
      );
      const cluster = yield* Technitium.Cluster("cluster", {
        domain,
        nodes: Arr.map(servers, ({ node }) => node),
      });
      yield* LabDns("names", { cluster, inventory: props.inventory, proxy: props.proxy });
      yield* Technitium.Blocklists("blocklists", { cluster, urls: [...props.blocklists] });
      yield* Effect.forEach(
        props.allowed,
        (allowed) => Technitium.AllowedDomain(`allowed-${allowed}`, { cluster, domain: allowed }),
        { concurrency: 1, discard: true },
      );
      return {
        primary: cluster.primaryUrl,
        jobs: Record.fromEntries(Arr.map(servers, ({ name, backup }) => [name, backup] as const)),
      };
    }),
  );

const Stored = Schema.Struct({ data: Schema.Struct({ adminPassword: Schema.String }) });
const Certificate = Schema.Struct({ certificate: Schema.String });

/** The DNS administrator, with the password and the CA of the servers' certificates as OpenBao has them now. */
export const dnsLogin = (bao: OpenBao.OpenBaoClient["Service"]) =>
  Effect.gen(function* () {
    const stored = yield* bao
      .read(`${mounts.kv}/data/${secretPath}`, "reading the DNS administrator's password", Stored)
      .pipe(Effect.flatMap(Effect.fromNullishOr));
    const ca = yield* bao
      .read(`${mounts.pki}/cert/ca`, "reading the services' CA", Certificate)
      .pipe(Effect.flatMap(Effect.fromNullishOr));
    const login: Technitium.Login = {
      username: "admin",
      password: Redacted.make(stored.data.adminPassword),
      ca: ca.certificate,
    };
    return login;
  }).pipe(Effect.orDie);

/** The DNS servers' login for `Technitium.providers`, read from OpenBao at each call: `Dns` makes it there. */
export const dnsCredentials = Layer.effect(
  Technitium.Credentials,
  OpenBao.OpenBaoClient.pipe(Effect.map(dnsLogin)),
);
