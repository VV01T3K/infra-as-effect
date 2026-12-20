// A stage of the Platform stack on this computer: a network, a Traefik that routes by the Docker labels of containers on it (as
// apps-proxy does in the lab), and this computer's Docker as the endpoint. Nothing reaches the lab.
import * as Docker from "@alchemy.run/docker";
import * as Output from "alchemy/Output";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Platform from "../../src/Platform/Contract.ts";
import { appsProxyImage } from "../../src/Proxy/AppsProxy.ts";
import { imageRef } from "../fixtures/Docker.ts";

const traefik = imageRef(appsProxyImage);

/** The base domain of the local stage: never resolved, requests name it in their Host header. */
export const domain = "apps.test";

export interface LocalPlatformProps {
  /** The OpenBao the apps' secrets are in, `http://<address>:8200`, with a kv-v2 engine at `kv`. */
  readonly openbao: string;
}

/** The Platform at a local stage. Its output also has the proxy's port on 127.0.0.1, for the test to call. */
export const make = (props: LocalPlatformProps) =>
  Platform.Platform.make(
    { providers: Docker.providers(), state: Platform.state },
    Effect.gen(function* () {
      const network = yield* Docker.Network("apps");
      const proxy = yield* Docker.Container("proxy", {
        image: traefik,
        networks: [{ name: network.name }],
        dnsSearch: ["."],
        ports: [{ external: "127.0.0.1:0", internal: 80 }],
        volumes: [
          {
            hostPath: "/var/run/docker.sock",
            containerPath: "/var/run/docker.sock",
            readOnly: true,
          },
        ],
        command: network.name.pipe(Output.map(traefikArgs)),
        start: true,
      });
      return {
        docker: "host=unix:///var/run/docker.sock",
        network: network.name,
        domain,
        scheme: "http",
        router: { entrypoints: "web" },
        secrets: { address: props.openbao, path: "kv/data/apps" },
        proxy: proxy.ports,
      };
    }),
  );

/** Traefik's settings: only containers that name this network, since other stages' apps share the Docker engine. */
const traefikArgs = (network: string) =>
  Arr.make(
    "--providers.docker=true",
    "--providers.docker.exposedbydefault=false",
    `--providers.docker.network=${network}`,
    `--providers.docker.constraints=Label(\`traefik.docker.network\`,\`${network}\`)`,
    "--entrypoints.web.address=:80",
  );
