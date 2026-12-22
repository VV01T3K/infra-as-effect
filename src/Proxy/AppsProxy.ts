// The proxy of the public apps' guest (mantis): routes by the Docker labels of the apps on its network, as the
// Platform's `routeLabels` set them. zoltan's Traefik stays the only entry point (docs/plan.md, "Proxy"): it forwards
// each app's name here over HTTPS and trusts only this proxy's CA (an inventory backend with `tls`).
import { isIP } from "node:net";
import * as Docker from "@alchemy.run/docker";
import * as Namespace from "alchemy/Namespace";
import * as Output from "alchemy/Output";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Pem from "../lib/Pem.ts";
import * as Host from "../providers/Host/index.ts";
import {
  directory,
  type PinnedImage,
  pinnedImage,
  secretFiles,
  type Target,
  type Value,
} from "../Target.ts";

/** Traefik's own image: the apps' proxy needs no plugin. */
export const appsProxyImage: PinnedImage = {
  name: "docker.io/library/traefik",
  tag: "v3.8.3@sha256:1b619d8d1a5b81c0669c88bb131d09e8fbf578f5105e6d4bc516121ef7db0a09",
};

export interface AppsProxyTls {
  /** Its certificate (PEM, with its intermediates), for the name the front proxy asks for. */
  readonly certificate: Value<string>;
  /** Its private key (PEM). */
  readonly key: Value<Redacted.Redacted>;
}

export interface AppsProxyProps {
  readonly target: Target;
  readonly tls: AppsProxyTls;
  /** The front proxy's IP address: the only one whose `X-Forwarded-*` headers (the visitor's address) are kept. */
  readonly front: string;
  /**
   * The port it serves HTTPS on, published on the target.
   * @default 443
   */
  readonly port?: number;
  /** @default appsProxyImage */
  readonly image?: PinnedImage;
  /**
   * Its directory on the target: its settings and certificate.
   * @default "/opt/apps-proxy"
   */
  readonly directory?: string;
}

export class InvalidAppsProxy extends Schema.TaggedError<
  InvalidAppsProxy,
  { readonly brand: unique symbol }
>()("InvalidAppsProxy", { problems: Schema.Array(Schema.String) }) {
  override get message(): string {
    return `invalid apps' proxy: ${Arr.join(this.problems, "; ")}`;
  }
}

/** Inside the container: the directory on the target, read only. */
const configPath = "/etc/traefik";
const tlsFile = "tls.yml";

/** Renders plain values as JSON (which is YAML too), with a newline at the end. */
const json = (value: unknown) =>
  Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))(value).pipe(
    Effect.map((text) => `${text}\n`),
    Effect.orDie,
  );

/** Traefik's settings: only containers whose labels name `network`, so nothing else on the engine gets a route. */
const settings = (network: string, front: string) => ({
  global: { checkNewVersion: false, sendAnonymousUsage: false, aliasHeadersStrategy: "delete" },
  log: { level: "INFO", noColor: true },
  ping: { entryPoint: "ping" },
  entryPoints: {
    websecure: {
      address: ":443",
      // The front proxy sends the visitor's address; anyone else's headers are replaced.
      forwardedHeaders: { trustedIPs: [front] },
      transport: { respondingTimeouts: { readTimeout: "10m" } },
    },
    ping: { address: ":8082" },
  },
  providers: {
    docker: {
      exposedByDefault: false,
      network,
      constraints: `Label(\`traefik.docker.network\`,\`${network}\`)`,
    },
    file: { filename: `${configPath}/${tlsFile}` },
  },
});

/**
 * The certificate it shows for every name, and post-quantum connections only: its one client is the front proxy, which
 * offers them (docs/decisions.md, "Post-quantum").
 */
const tlsSettings = {
  tls: {
    options: {
      default: { minVersion: "VersionTLS13", curvePreferences: ["X25519MLKEM768"] },
    },
    stores: {
      default: {
        defaultCertificate: {
          certFile: `${configPath}/tls.pem`,
          keyFile: "/run/secrets/tls.key",
        },
      },
    },
  },
};

/** What is wrong with a pair given here. One that a resource issues is known only once it has: a pair by its making. */
const tlsProblems = ({ certificate, key }: AppsProxyTls): ReadonlyArray<string> => {
  if (Output.isOutput(certificate) || Output.isOutput(key)) return [];
  return Option.match(Pem.certificates(certificate), {
    onNone: () => ["tls.certificate holds something other than PEM certificates"],
    onSome: (pem) =>
      Pem.isForKey(Redacted.value(key))(pem)
        ? []
        : ["tls.certificate's first certificate is not for tls.key"],
  });
};

/**
 * Traefik on `target` for the public apps: a Docker network the apps join, and routes from their labels (the
 * Platform's `router` settings: entry point `websecure`, TLS on). Its output is what the Platform's live stage passes
 * on, and where the front proxy's backend is. Fails with `InvalidAppsProxy`, declaring nothing, when `front` is not
 * one IP address, or `tls.certificate` is not certificates alone (it goes to a file anyone on the target reads, and
 * into the state unsealed) or not for `tls.key` (Traefik would fail to load it and have no certificate to serve, so
 * every app would stop answering).
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const AppsProxy = (id: string, props: AppsProxyProps) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const { target } = props;
      const problems = [
        ...(isIP(props.front) === 0 ? [`front ("${props.front}") is not one IP address`] : []),
        ...tlsProblems(props.tls),
      ];
      if (Arr.isArrayNonEmpty(problems)) return yield* InvalidAppsProxy.make({ problems });
      const path = props.directory ?? "/opt/apps-proxy";
      const port = props.port ?? 443;
      const network = yield* Docker.Network("network", { context: target.context });
      const dir = yield* directory("directory", target, path);
      const staticFile = yield* Host.File("settings", {
        host: dir.host,
        path: `${path}/traefik.yml`,
        content: network.name.pipe(Output.mapEffect((name) => json(settings(name, props.front)))),
      });
      const tlsYml = yield* json(tlsSettings);
      const tlsConfig = yield* Host.File("tls-settings", {
        host: dir.host,
        path: `${path}/${tlsFile}`,
        content: tlsYml,
      });
      const certificate = yield* Host.File("certificate", {
        host: dir.host,
        path: `${path}/tls.pem`,
        content: props.tls.certificate,
      });
      const secrets = yield* secretFiles("secrets", target, `${path}-secrets`, {
        "tls.key": props.tls.key,
      });
      const image = yield* pinnedImage("image", props.image ?? appsProxyImage, target);
      const container = yield* Docker.Container("container", {
        context: target.context,
        image,
        networks: [{ name: network.name }],
        ports: [{ external: port, internal: 443 }],
        volumes: [
          { hostPath: path, containerPath: configPath, readOnly: true },
          // Read only: Traefik only reads the apps' labels.
          {
            hostPath: "/var/run/docker.sock",
            containerPath: "/var/run/docker.sock",
            readOnly: true,
          },
          ...secrets.volumes,
        ],
        labels: {
          // Read at start: a file written again (also one put back after a change on the host) replaces it.
          "infra-as-effect.settings-revision": staticFile.revision,
          "infra-as-effect.tls-settings-revision": tlsConfig.revision,
          "infra-as-effect.certificate-revision": certificate.revision,
          ...secrets.labels,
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
      return {
        container,
        /** The network the apps join. */
        network: network.name,
        /** The Platform's `router` settings for every app on it. */
        router: { entrypoints: "websecure", tls: "true" },
      };
    }),
  );
