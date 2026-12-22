// Routes are checked here and written as one file: Traefik's file provider drops every file of its folder when one
// fails to load. The bouncer's two modes are in docs/decisions.md.
import { fileURLToPath } from "node:url";
import * as Docker from "@alchemy.run/docker";
import type { Input } from "alchemy/Input";
import * as Namespace from "alchemy/Namespace";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Data from "../Backups/Data.ts";
import * as Inventory from "../Inventory.ts";
import { LoadedImage } from "../providers/Docker/LoadedImage.ts";
import * as Host from "../providers/Host/index.ts";
import { directory, type PinnedImage, secretFiles, type Target } from "../Target.ts";
import { Cloudflared } from "./Cloudflared.ts";
import type { Bouncer } from "./CrowdSec.ts";

/** How Traefik proves to the ACME server that it holds a domain: a TXT record (DNS-01). */
export type AcmeDns =
  | {
      /** Cloudflare's API, with a token that may edit the zone's DNS. */
      readonly provider: "cloudflare";
      readonly apiToken: Redacted.Redacted;
    }
  | {
      /**
       * Pebble's challenge test server (pebble-challtestsrv), for stages that must never reach a real ACME
       * server: Traefik sets the record through its management API and asks its DNS server for it.
       */
      readonly provider: "challtestsrv";
      /** Its management API, `http://<host>:<port>`. */
      readonly url: string;
      /** Its DNS server, `<host>:<port>`. */
      readonly resolver: string;
    };

export interface Acme {
  /** The ACME directory, e.g. Let's Encrypt's. No default: a test must never reach a real one by accident. */
  readonly server: string;
  /** @default none: the account has no address */
  readonly email?: string;
  readonly dns: AcmeDns;
  /** PEM of a CA to trust for the ACME server, besides the system's (Pebble's test CA). */
  readonly ca?: string;
}

/**
 * The Cloudflare tunnel in front of Traefik: cloudflared on a private network the two share with fixed addresses.
 * Forwarded headers and CF-Connecting-IP are trusted from the connector's address only.
 */
export interface TraefikTunnel {
  /** The tunnel's token (`Edge(...).tunnel.token`). */
  readonly token: Input<Redacted.Redacted>;
  /** The shared network's subnet, e.g. `172.31.255.0/29`. */
  readonly subnet: string;
  /** Traefik's address on it: the tunnel's origin (`Edge`'s `origin`). */
  readonly proxy: string;
  /** cloudflared's address on it. */
  readonly connector: string;
  /** Where cloudflared dials Cloudflare's edge (`CloudflaredProps.edge`). */
  readonly edge?: ReadonlyArray<string>;
  /** @default cloudflaredImage */
  readonly image?: PinnedImage;
}

export interface TraefikProps {
  readonly target: Target;
  /** Its routes, and the hosts and backends they reach: made by `Inventory.make`. */
  readonly inventory: Inventory.Checked;
  readonly acme: Acme;
  /** CrowdSec's local API (`CrowdSec(...).bouncer`). */
  readonly crowdsec: Bouncer;
  /** More Docker networks to join: where backends or the ACME server are, by name. */
  readonly networks?: ReadonlyArray<Input<string>>;
  /** The Cloudflare tunnel's connector in front of the public routes; none: no tunnel. */
  readonly tunnel?: TraefikTunnel;
  /**
   * Its directory on the target: the static settings, `dynamic/routes.yml`, and what ACME needs.
   * @default "/opt/traefik"
   */
  readonly directory?: string;
}

/** Inside the container: the directory on the target, read only. */
const configPath = "/etc/traefik";
const routesFile = "dynamic/routes.yml";
const acmeScript = "acme-dns.sh";
const acmeCa = "acme-ca.pem";
const resolver = "acme";
const pluginModule = "github.com/maxlerebourg/crowdsec-bouncer-traefik-plugin";
/** The middleware each exposure's routes use. */
const middleware = (exposure: Inventory.Exposure) => `crowdsec-${exposure}`;

/** The image: Traefik with the bouncer's code, built on this computer. */
const imageDirectory = fileURLToPath(new URL("../../images/traefik", import.meta.url));

/**
 * The CrowdSec bouncer for `exposure`: `public` uses mode `none` (fails closed), `lan` mode `live` (fails open). Behind
 * the tunnel the client's address is CF-Connecting-IP, read only from `connector`.
 */
const bouncerMiddleware = (
  bouncer: Bouncer,
  exposure: Inventory.Exposure,
  connector: string | undefined,
) => ({
  plugin: {
    crowdsec: {
      enabled: true,
      ...(exposure === "public"
        ? { crowdsecMode: "none", updateMaxFailure: 0 }
        : {
            crowdsecMode: "live",
            updateMaxFailure: -1,
            defaultDecisionSeconds: bouncer.decisionCacheSeconds,
          }),
      crowdsecLapiScheme: "http",
      crowdsecLapiHost: bouncer.lapi,
      crowdsecLapiKeyFile: "/run/secrets/crowdsec-key",
      ...(connector === undefined
        ? {
            // No proxy in front: never take the client's address from a header (an empty list would trust
            // anyone's), always from the connection.
            forwardedHeadersTrustedIPs: ["127.0.0.1/32"],
          }
        : {
            forwardedHeadersCustomName: "CF-Connecting-IP",
            forwardedHeadersTrustedIPs: [`${connector}/32`],
          }),
    },
  },
});

/** Traefik's settings that need a restart to change: `traefik.yml`. */
const renderStatic = (acme: Acme, connector: string | undefined) => {
  const dns =
    acme.dns.provider === "cloudflare"
      ? { provider: "cloudflare", resolvers: ["1.1.1.1:53", "1.0.0.1:53"] }
      : {
          provider: "exec",
          resolvers: [acme.dns.resolver],
          // The test server answers only the records it was given: no zone to find, nothing to wait for.
          propagation: { disableChecks: true },
        };
  return {
    global: { checkNewVersion: false, sendAnonymousUsage: false, aliasHeadersStrategy: "delete" },
    log: { level: "INFO", noColor: true },
    // One JSON line per request on standard output, which CrowdSec reads from Docker. Request headers are left
    // out (credentials), except the User-Agent CrowdSec's scenarios look at.
    accessLog: {
      format: "json",
      fields: { headers: { defaultMode: "drop", names: { "User-Agent": "keep" } } },
    },
    ping: { entryPoint: "ping" },
    entryPoints: {
      web: {
        address: ":80",
        http: {
          redirections: { entryPoint: { to: "websecure", scheme: "https", permanent: true } },
        },
      },
      websecure: {
        address: ":443",
        http3: {},
        // X-Forwarded-* from the tunnel's connector only; anyone else's are replaced.
        ...(connector === undefined
          ? {}
          : { forwardedHeaders: { trustedIPs: [`${connector}/32`] } }),
        // Long Git pushes: Traefik's default cuts a request off after 60 s.
        transport: { respondingTimeouts: { readTimeout: "10m" } },
        http: {
          // Forgejo's API takes branch names and file paths with encoded slashes.
          encodedCharacters: { allowEncodedSlash: true, allowEncodedPercent: true },
          tls: { certResolver: resolver },
        },
      },
      ping: { address: ":8082" },
    },
    certificatesResolvers: {
      [resolver]: {
        acme: {
          caServer: acme.server,
          ...(acme.email === undefined ? {} : { email: acme.email }),
          storage: "/acme/acme.json",
          dnsChallenge: dns,
        },
      },
    },
    providers: { file: { filename: `${configPath}/${routesFile}`, watch: true } },
    experimental: { localPlugins: { crowdsec: { moduleName: pluginModule } } },
  };
};

export interface Rendered {
  /** `traefik.yml`, the static settings. */
  readonly static: string;
  /** `dynamic/routes.yml`, every route. */
  readonly routes: string;
}

/** The settings Traefik connects to an HTTPS backend with. */
const transport = (backend: string) => `backend-${backend}`;

/** The wildcard certificate for `domain`, as a router asks for it. */
const wildcard = (domain: string) => ({ main: `*.${domain}` });

/** Renders the plain values Traefik reads as JSON (which is YAML too), with a newline at the end. */
const json = (value: unknown) =>
  Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))(value).pipe(
    Effect.map((text) => `${text}\n`),
    Effect.orDie,
  );

/**
 * Renders Traefik's two files from the inventory, or fails with every route that can't work
 * (`Inventory.routes`).
 */
export const render = Effect.fn("Traefik.render")(function* (props: {
  readonly inventory: Inventory.Checked;
  readonly acme: Acme;
  readonly bouncer: Bouncer;
  /** The tunnel's connector's address, when there is one. */
  readonly connector?: string;
}) {
  const { bouncer, connector } = props;
  const { domains } = props.inventory.inventory;
  const routes = yield* Inventory.routes(props.inventory);
  // A backend over HTTPS: its certificate must be for its name and come from its CA, and no other CA.
  const transports = Record.fromEntries(
    Arr.flatMap(routes, (route) =>
      route.tls === undefined
        ? []
        : [
            [
              transport(route.backend),
              { serverName: route.tls.serverName, rootCAs: [route.tls.ca] },
            ] as const,
          ],
    ),
  );
  const dynamic = {
    http: {
      routers: {
        // Asks for every wildcard certificate, also before a route names it. Its rule matches no real name.
        "wildcard-certificates": {
          rule: "Host(`wildcard-certificates.invalid`)",
          entryPoints: ["websecure"],
          service: "noop@internal",
          tls: {
            certResolver: resolver,
            domains: [wildcard(domains.public), wildcard(domains.lan)],
          },
        },
        ...Record.fromEntries(
          Arr.map(routes, (route) => [
            `route-${route.name}`,
            {
              rule: `Host(\`${route.hostName}\`)`,
              entryPoints: ["websecure"],
              middlewares: [middleware(route.exposure)],
              service: `route-${route.name}`,
              tls: { certResolver: resolver, domains: [wildcard(route.domain)] },
            },
          ]),
        ),
      },
      middlewares: {
        "crowdsec-public": bouncerMiddleware(bouncer, "public", connector),
        "crowdsec-lan": bouncerMiddleware(bouncer, "lan", connector),
      },
      services: Record.fromEntries(
        Arr.map(routes, (route) => [
          `route-${route.name}`,
          {
            loadBalancer: {
              servers: [{ url: route.url }],
              ...(route.tls === undefined ? {} : { serversTransport: transport(route.backend) }),
            },
          },
        ]),
      ),
      ...(Record.isEmptyRecord(transports) ? {} : { serversTransports: transports }),
    },
    // A name with no certificate is refused at the handshake: only names under the wildcards connect.
    tls: { options: { default: { sniStrict: true } } },
  };
  const rendered: Rendered = {
    static: yield* json(renderStatic(props.acme, connector)),
    routes: yield* json(dynamic),
  };
  return rendered;
});

/** Sets and clears the challenge's TXT record on pebble-challtestsrv: lego's `exec` provider runs it. */
const challtestsrvScript = (url: string) => `#!/bin/sh
# Managed by infra-as-effect (src/Proxy/Traefik.ts). lego runs: $0 present|cleanup <fqdn> <value>
case "$1" in
present) exec wget -q -O /dev/null --post-data "{\\"host\\":\\"$2\\",\\"value\\":\\"$3\\"}" ${url}/set-txt ;;
cleanup) exec wget -q -O /dev/null --post-data "{\\"host\\":\\"$2\\"}" ${url}/clear-txt ;;
esac
`;

/**
 * Traefik on `target`, publishing 80 (a redirect) and 443, with wildcard certificates from ACME over DNS-01 and
 * CrowdSec's bouncer on every route. Fails with `Inventory.InvalidRoutes`, writing nothing, when a route can't work.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const Traefik = (id: string, props: TraefikProps) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const { target, acme } = props;
      const { tunnel } = props;
      const rendered = yield* render({
        inventory: props.inventory,
        acme,
        bouncer: props.crowdsec,
        ...(tunnel === undefined ? {} : { connector: tunnel.connector }),
      });
      const path = props.directory ?? "/opt/traefik";

      const dir = yield* directory("directory", target, path, ["dynamic"]);
      const settings = yield* Host.File("settings", {
        host: dir.host,
        path: `${path}/traefik.yml`,
        content: rendered.static,
      });
      const routes = yield* Host.File("routes", {
        host: dir.host,
        path: `${path}/${routesFile}`,
        content: rendered.routes,
      });
      const script =
        acme.dns.provider === "challtestsrv"
          ? yield* Host.File("acme-script", {
              host: dir.host,
              path: `${path}/${acmeScript}`,
              content: challtestsrvScript(acme.dns.url),
              mode: "0755",
            })
          : undefined;
      const ca =
        acme.ca === undefined
          ? undefined
          : yield* Host.File("acme-ca", {
              host: dir.host,
              path: `${path}/${acmeCa}`,
              content: acme.ca,
            });

      const secrets = yield* secretFiles("secrets", target, `${path}-secrets`, {
        "crowdsec-key": props.crowdsec.key,
        ...(acme.dns.provider === "cloudflare" ? { "cloudflare-token": acme.dns.apiToken } : {}),
      });
      const built = yield* Docker.Image("image", {
        // Without provenance, a build of the same files gets the same id: no new image at every plan.
        build: { context: imageDirectory, options: ["--provenance=false"] },
      });
      const image = yield* LoadedImage("loaded-image", { image: built, context: target.context });
      const network = yield* Docker.Network("network", { context: target.context });
      const certificates = yield* Data.volume("certificates", {
        target,
        backup: Data.exempt(
          "ACME's account and certificates: Traefik asks for them again at start (two wildcard certificates, well within Let's Encrypt's limits)",
        ),
      });
      // Only Traefik and cloudflared: no way out through it.
      const ingress =
        tunnel === undefined
          ? undefined
          : yield* Docker.Network("ingress", {
              context: target.context,
              internal: true,
              ipam: { config: [{ subnet: tunnel.subnet }] },
            });

      const container = yield* Docker.Container("container", {
        context: target.context,
        image,
        environment: {
          // lego reads `<variable>_FILE` for each of its variables.
          ...(acme.dns.provider === "cloudflare"
            ? { CF_DNS_API_TOKEN_FILE: "/run/secrets/cloudflare-token" }
            : { EXEC_PATH: `${configPath}/${acmeScript}` }),
          ...(acme.ca === undefined ? {} : { LEGO_CA_CERTIFICATES: `${configPath}/${acmeCa}` }),
        },
        networks: [
          { name: network.name },
          { name: props.crowdsec.network },
          ...Arr.map(props.networks ?? [], (name) => ({ name })),
          ...(tunnel === undefined || ingress === undefined
            ? []
            : [{ name: ingress.name, ipv4Address: tunnel.proxy }]),
        ],
        ports: [
          { external: 80, internal: 80 },
          { external: 443, internal: 443 },
          { external: 443, internal: 443, protocol: "udp" },
        ],
        volumes: [
          // The folder, not single files: a file replaced by a rename is seen inside the container.
          { hostPath: path, containerPath: configPath, readOnly: true },
          { hostPath: certificates.volume.name, containerPath: "/acme" },
          ...secrets.volumes,
        ],
        labels: {
          // Static settings are read at start only: a file written again (also one put back after a change on the
          // host) replaces the container.
          "infra-as-effect.settings-revision": settings.revision,
          // Paths, not hashes: written before Traefik starts but never restart it. Traefik watches its routes, and
          // lego runs the script anew for each challenge.
          "infra-as-effect.routes": routes.path,
          ...(script === undefined ? {} : { "infra-as-effect.acme-script": script.path }),
          // Read at start.
          ...(ca === undefined ? {} : { "infra-as-effect.acme-ca-revision": ca.revision }),
          // CrowdSec reads this container's access log (CrowdSec.ts, its acquisition).
          ...secrets.labels,
          "crowdsec.enable": "true",
          "crowdsec.labels.type": "traefik",
        },
        healthcheck: {
          cmd: ["CMD", "traefik", "healthcheck", "--ping"],
          interval: "10 seconds",
          timeout: "5 seconds",
          startPeriod: "30 seconds",
          startInterval: "2 seconds",
        },
        restart: "unless-stopped",
        noNewPrivileges: true,
        dnsSearch: ["."],
        start: true,
      });

      const connector =
        tunnel === undefined || ingress === undefined
          ? undefined
          : yield* Cloudflared("cloudflared", {
              target,
              token: tunnel.token,
              ingress: ingress.name,
              address: tunnel.connector,
              ...(tunnel.edge === undefined ? {} : { edge: tunnel.edge }),
              ...(tunnel.image === undefined ? {} : { image: tunnel.image }),
            });

      return { container, image: built, cloudflared: connector?.container };
    }),
  );
