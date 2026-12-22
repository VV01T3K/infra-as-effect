import * as Docker from "@alchemy.run/docker";
import type { Input } from "alchemy/Input";
import * as Namespace from "alchemy/Namespace";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import { type PinnedImage, pinnedImage, secretFiles, type Target } from "../Target.ts";

export const cloudflaredImage: PinnedImage = {
  name: "docker.io/cloudflare/cloudflared",
  tag: "2026.12.2@sha256:1984c699f48667554b8249e4f4953bf3d217ec20a9f6974a3770fb79712087e4",
};

export interface CloudflaredProps {
  readonly target: Target;
  /** The tunnel's token (`Edge(...).tunnel.token`). */
  readonly token: Input<Redacted.Redacted>;
  /** The private network it shares with Traefik, by name. */
  readonly ingress: Input<string>;
  /** Its own fixed address on `ingress`: the one address Traefik trusts forwarded headers from. */
  readonly address: string;
  /**
   * Where it dials Cloudflare's edge, as `host:port`; none: where Cloudflare's DNS says. When that lookup fails it
   * exits, so a place with no way out gives it an address that answers nothing instead: it keeps dialing.
   */
  readonly edge?: ReadonlyArray<string>;
  /** @default cloudflaredImage */
  readonly image?: PinnedImage;
  /**
   * Its folder on the target: the token file (`secretFiles`).
   * @default "/opt/cloudflared-secrets"
   */
  readonly secrets?: string;
}

/**
 * The Cloudflare tunnel's connector on `target`: `ingress` at `address`, and a network of its own for its way out.
 * Read-only, with no capabilities. Only post-quantum connections to Cloudflare, which only QUIC carries: it needs UDP
 * port 7844 out and, at every start, `api.cftunnel.com` over HTTPS for Cloudflare's post-quantum root certificate. It
 * stays down rather than falling back (docs/decisions.md, "Post-quantum").
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const Cloudflared = (id: string, props: CloudflaredProps) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const { target } = props;
      const secrets = yield* secretFiles(
        "secrets",
        target,
        props.secrets ?? "/opt/cloudflared-secrets",
        { token: props.token },
      );
      const image = yield* pinnedImage("image", props.image ?? cloudflaredImage, target);
      const outbound = yield* Docker.Network("outbound", { context: target.context });
      const container = yield* Docker.Container("container", {
        context: target.context,
        image,
        command: [
          "tunnel",
          "--no-autoupdate",
          "--protocol",
          "quic",
          ...Arr.flatMap(props.edge ?? [], (address) => ["--edge", address]),
          "--metrics",
          "0.0.0.0:2000",
          "run",
          "--post-quantum",
        ],
        environment: { TUNNEL_TOKEN_FILE: "/run/secrets/token" },
        volumes: secrets.volumes,
        labels: secrets.labels,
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
