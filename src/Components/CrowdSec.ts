// CrowdSec (infra-as-script's services/traefik, its "crowdsec" service): reads Traefik's access log, decides which
// clients to block, and answers Traefik's bouncer (Traefik.ts) on its local API. Deploy it first and hand its
// `bouncer` to Traefik.
import * as Docker from "@alchemy.run/docker";
import type { Input } from "alchemy/Input";
import * as Namespace from "alchemy/Namespace";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Host from "../Host/index.ts";
import * as Data from "./Data.ts";
import { directory, type PinnedImage, pinnedImage, type Target } from "./Target.ts";

/** infra-as-script's services/traefik/versions.yml (`crowdsec_image`). */
export const image: PinnedImage = {
  name: "docker.io/crowdsecurity/crowdsec",
  tag: "v1.8.2@sha256:65b74942f7e7ed5c60fde4ac15fc4ba715904c398c8b16dd451f4907d90347d4",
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
const acquisition = `# Managed by infra-as-effect (src/Components/CrowdSec.ts).
source: docker
use_container_labels: true
`;

export interface CrowdSecProps {
  readonly target: Target;
  /** The key Traefik's bouncer logs in with. Changing it later needs the old bouncer removed by hand (`cscli`). */
  readonly bouncerKey: Redacted.Redacted;
  /**
   * For stages with no way out (the dev stage): no Central API (community blocklists), and only the local API,
   * no agent: the agent installs its parsers and scenarios from CrowdSec's hub at every start. The bouncer then
   * gets only the decisions added by hand (`cscli decisions add`).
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
  readonly key: Redacted.Redacted;
  readonly decisionCacheSeconds: number;
}

/**
 * CrowdSec on `target`: its local API on an internal network of its own, which Traefik joins; its configuration and
 * its database in Docker volumes; with the agent, Traefik's access log read from Docker. Returns the container and
 * the `bouncer` to give Traefik.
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
          "decisions expire within hours and the bouncer registers again from BOUNCER_KEY at start; with the agent, the hub's items install again",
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
        environment: {
          [`BOUNCER_KEY_${bouncerName}`]: props.bouncerKey,
          ...(offline
            ? { DISABLE_ONLINE_API: "true", DISABLE_AGENT: "true" }
            : {
                COLLECTIONS:
                  "crowdsecurity/traefik crowdsecurity/http-cve crowdsecurity/whitelist-good-actors",
              }),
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
        // A single mounted file isn't replaced in a running container: a new one replaces the container.
        labels: { "infra-as-effect.acquis-sha256": acquis.sha256 },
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
