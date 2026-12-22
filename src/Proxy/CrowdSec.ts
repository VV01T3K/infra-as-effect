import * as Docker from "@alchemy.run/docker";
import type { Input } from "alchemy/Input";
import * as Namespace from "alchemy/Namespace";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Data from "../Backups/Data.ts";
import * as Host from "../providers/Host/index.ts";
import { directory, type PinnedImage, pinnedImage, secretFiles, type Target } from "../Target.ts";

export const image: PinnedImage = {
  name: "docker.io/crowdsecurity/crowdsec",
  tag: "v1.8.3@sha256:37c8e8120838a18e1e27e1cd175764018143121972f3934ae801129fcc3c3c42",
};

/** The local API's address on the component's network, as the bouncer reaches it. */
const alias = "crowdsec";
const lapiPort = 8080;

/** The name Traefik's bouncer is registered under. Its key is set only when the name is new (the image's start). */
const bouncerName = "traefik";

/**
 * Which logs CrowdSec reads: those of the containers labelled `crowdsec.enable=true`, parsed as their
 * `crowdsec.labels.type` label says (Traefik sets both on its container). So CrowdSec needs no container's name.
 */
const acquisition = `# Managed by infra-as-effect (src/Proxy/CrowdSec.ts).
source: docker
use_container_labels: true
`;

export interface CrowdSecProps {
  readonly target: Target;
  /** The key Traefik's bouncer logs in with. Changing it later needs the old bouncer removed by hand (`cscli`). */
  readonly bouncerKey: Input<Redacted.Redacted>;
  /**
   * For stages with no way out: the local API only, no agent (it installs hub items at every start) and no Central
   * API. Decisions come only from `cscli decisions add`.
   * @default false
   */
  readonly offline?: boolean;
  /**
   * How long the bouncer trusts, on LAN routes, that a client is not blocked before asking again (the plugin's
   * `defaultDecisionSeconds`). Public routes ask at every request.
   * @default 60
   */
  readonly decisionCacheSeconds?: number;
  /**
   * Its directory on the target (the acquisition file).
   * @default "/opt/crowdsec"
   */
  readonly directory?: string;
}

/** What Traefik's bouncer needs: where the local API answers, and how to log in. */
export interface Bouncer {
  /** The Docker network the local API is on: Traefik joins it. */
  readonly network: Input<string>;
  /** `host:port` of the local API on that network. */
  readonly lapi: string;
  readonly key: Input<Redacted.Redacted>;
  readonly decisionCacheSeconds: number;
}

/**
 * CrowdSec on `target`: reads Traefik's access log and answers its bouncer on an internal network Traefik joins.
 * Returns the container and the `bouncer` to give Traefik.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const CrowdSec = (id: string, props: CrowdSecProps) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const { target } = props;
      const offline = props.offline ?? false;
      const path = props.directory ?? "/opt/crowdsec";

      const dir = yield* directory("directory", target, path);
      const acquis = yield* Host.File("acquisition", {
        host: dir.host,
        path: `${path}/acquis.yaml`,
        content: acquisition,
      });

      // The image's start registers a bouncer for each `/run/secrets/bouncer_key_<name>` (docker_start.sh).
      const secrets = yield* secretFiles("secrets", target, `${path}-secrets`, {
        [`bouncer_key_${bouncerName}`]: props.bouncerKey,
      });
      const loaded = yield* pinnedImage("image", image, target);
      // Internal: Traefik reaches the local API here, and nothing else does.
      const network = yield* Docker.Network("network", { context: target.context, internal: true });
      // Nothing to back up: everything here comes back at the next start.
      const config = yield* Data.volume("config", {
        target,
        backup: Data.exempt(
          "CrowdSec's configuration: the image writes it at the first start, and the acquisition is the repo's",
        ),
      });
      const data = yield* Data.volume("data", {
        target,
        backup: Data.exempt(
          "decisions expire within hours and the bouncer registers again from its key file at start; with the agent, the hub's items install again",
        ),
      });
      // The agent's way out: hub updates and the Central API.
      const outbound = offline
        ? undefined
        : yield* Docker.Network("outbound", { context: target.context });

      const container = yield* Docker.Container("container", {
        context: target.context,
        image: loaded,
        hostname: alias,
        environment: offline
          ? { DISABLE_ONLINE_API: "true", DISABLE_AGENT: "true" }
          : {
              COLLECTIONS:
                "crowdsecurity/traefik crowdsecurity/http-cve crowdsecurity/whitelist-good-actors",
            },
        networks: [
          { name: network.name, aliases: [alias] },
          ...(outbound === undefined ? [] : [{ name: outbound.name }]),
        ],
        volumes: [
          { hostPath: config.volume.name, containerPath: "/etc/crowdsec" },
          { hostPath: data.volume.name, containerPath: "/var/lib/crowdsec/data" },
          // The repo's copy replaces the one in the volume.
          { hostPath: acquis.path, containerPath: "/etc/crowdsec/acquis.yaml", readOnly: true },
          ...secrets.volumes,
          // The agent reads the containers' logs; without it nothing needs the engine.
          ...(offline
            ? []
            : [
                {
                  hostPath: "/var/run/docker.sock",
                  containerPath: "/var/run/docker.sock",
                  readOnly: true,
                },
              ]),
        ],
        // A single mounted file isn't replaced in a running container: a file written again (also one put back after a
        // change on the host) replaces the container.
        labels: { "infra-as-effect.acquis-revision": acquis.revision, ...secrets.labels },
        healthcheck: {
          cmd: ["CMD", "cscli", "lapi", "status"],
          interval: "15 seconds",
          timeout: "10 seconds",
          retries: 8,
          startPeriod: "60 seconds",
          startInterval: "2 seconds",
        },
        restart: "unless-stopped",
        noNewPrivileges: true,
        dnsSearch: ["."],
        start: true,
      });

      const bouncer: Bouncer = {
        network: network.name,
        lapi: `${alias}:${lapiPort}`,
        key: props.bouncerKey,
        decisionCacheSeconds: props.decisionCacheSeconds ?? 60,
      };
      return { container, bouncer };
    }),
  );
