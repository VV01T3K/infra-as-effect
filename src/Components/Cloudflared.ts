// cloudflared (infra-as-script's services/traefik, cloudflared.compose.yaml.j2): the Cloudflare tunnel's connector.
// It dials out to Cloudflare from a network of its own and passes the tunnel's requests to Traefik on a private
// network the two share, where each has a fixed address. The tunnel's routes name Traefik by that address (Edge.ts),
// never by a short name: a container's search domain once turned `caddy` into a public host (quirk 12).
import * as Docker from "@alchemy.run/docker";
import type { Input } from "alchemy/Input";
import * as Namespace from "alchemy/Namespace";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import { type PinnedImage, pinnedImage, type Target } from "./Target.ts";

export const cloudflaredImage: PinnedImage = {
  name: "docker.io/cloudflare/cloudflared",
  tag: "2026.11.2@sha256:55c7e3e8d89d5e8d20b75a82f3602cbf98e06db406e73e282073cfdc5a9a3af6",
};

export interface CloudflaredProps {
  readonly target: Target;
  /** The tunnel's token (`Edge(...).tunnel.token`). */
  readonly token: Input<Redacted.Redacted>;
  /** The private network it shares with Traefik, by name. */
  readonly ingress: Input<string>;
  /** Its own fixed address on `ingress`: the one address Traefik trusts forwarded headers from. */
  readonly address: string;
  /** @default cloudflaredImage */
  readonly image?: PinnedImage;
}

/**
 * The connector on `target`: `ingress` at `address`, and a network of its own for its way out. Read-only, with no
 * capabilities; its metrics on port 2000 inside its networks only.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const Cloudflared = (id: string, props: CloudflaredProps) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const { target } = props;
      const image = yield* pinnedImage("image", props.image ?? cloudflaredImage, target);
      const outbound = yield* Docker.Network("outbound", { context: target.context });
      const container = yield* Docker.Container("container", {
        context: target.context,
        image,
        command: ["tunnel", "--no-autoupdate", "--metrics", "0.0.0.0:2000", "run"],
        environment: { TUNNEL_TOKEN: props.token },
        networks: [{ name: props.ingress, ipv4Address: props.address }, { name: outbound.name }],
        readOnlyRootFilesystem: true,
        capDrop: ["ALL"],
        noNewPrivileges: true,
        dnsSearch: ["."],
        restart: "unless-stopped",
        start: true,
      });
      return { container };
    }),
  );
