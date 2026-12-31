// Headscale, a local control plane standing in for Tailscale's: nothing reaches Tailscale's own. tailscaled talks to
// a control plane over TLS only, so Headscale serves a certificate from a CA of the run, which the nodes trust.
import * as Docker from "@alchemy.run/docker";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Host from "../../src/providers/Host/index.ts";
import { policy } from "../../src/Tailscale/index.ts";
import {
  directory,
  type PinnedImage,
  pinnedImage,
  secretFiles,
  type Target,
} from "../../src/Target.ts";

export const pinned: PinnedImage = {
  name: "headscale/headscale",
  tag: "v0.29.9@sha256:283bc78297214ae91da36c90ac0ee71c81a98afc2d47e0f4bd1eecde049ae1c8",
};
export const image = `${pinned.name}:${pinned.tag}`;

/** Headscale's settings, for nodes that reach it at `serverUrl`, its TLS key at `tlsKey` in its container. */
export const config = ({
  serverUrl,
  tlsKey = "/etc/headscale/tls.key",
}: {
  readonly serverUrl: string;
  readonly tlsKey?: string;
}) => `server_url: ${serverUrl}
listen_addr: 0.0.0.0:443
metrics_listen_addr: 127.0.0.1:9090
grpc_listen_addr: 127.0.0.1:50443
tls_cert_path: /etc/headscale/tls.crt
tls_key_path: ${tlsKey}
noise:
  private_key_path: /var/lib/headscale/noise_private.key
prefixes:
  v4: 100.64.0.0/10
  v6: fd7a:115c:a1e0::/48
  allocation: sequential
# Headscale needs a relay to name; this one answers nothing, and the stage's nodes need none.
derp:
  server:
    enabled: false
  urls: []
  paths: [/etc/headscale/derp.yaml]
  auto_update_enabled: false
database:
  type: sqlite
  sqlite:
    path: /var/lib/headscale/db.sqlite
dns:
  magic_dns: false
  base_domain: tailnet.invalid
  override_local_dns: false
policy:
  mode: file
  path: /etc/headscale/policy.json
unix_socket: /var/run/headscale/headscale.sock
unix_socket_permission: "0770"
`;

export const derpMap = `regions:
  900:
    regionid: 900
    regioncode: none
    regionname: Answers nothing
    nodes:
      - name: 900a
        regionid: 900
        hostname: derp.invalid
`;

/** The container's name on its target. */
export const name = "headscale";

/**
 * Headscale on `target`, published at `port`, reached at `serverUrl`, with `tls` from the run's CA and the policy the
 * lab's `policy()` renders for `tag`'s `routes`.
 */
export const OnTarget = (props: {
  readonly target: Target;
  readonly serverUrl: string;
  readonly port: number;
  readonly tls: { readonly certificate: string; readonly key: Redacted.Redacted };
  readonly tag: string;
  readonly routes: ReadonlyArray<string>;
}) =>
  Effect.gen(function* () {
    const { target } = props;
    const path = "/opt/headscale-stand-in";
    const dir = yield* directory("headscale-directory", target, path);
    // The key in a folder only root may enter, mounted alone (src/Target.ts).
    const secrets = yield* secretFiles("headscale-secrets", target, `${path}-secrets`, {
      "tls.key": props.tls.key,
    });
    const policyJson = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
      policy({ tag: props.tag, owners: ["owner@"], routes: props.routes, exitNode: true }),
    );
    const files = yield* Effect.forEach(
      [
        ["config.yaml", config({ serverUrl: props.serverUrl, tlsKey: "/run/secrets/tls.key" })],
        ["derp.yaml", derpMap],
        ["policy.json", policyJson],
        ["tls.crt", props.tls.certificate],
      ] as const,
      ([file, content]) =>
        Host.File(`headscale-${file}`, {
          host: dir.host,
          path: `${path}/${file}`,
          content,
          mode: "0644",
        }),
      { concurrency: 1 },
    );
    return yield* Docker.Container("headscale", {
      context: target.context,
      name,
      image: yield* pinnedImage("headscale-image", pinned, target),
      command: ["serve"],
      ports: [{ external: props.port, internal: 443 }],
      dnsSearch: ["."],
      volumes: [
        { hostPath: path, containerPath: "/etc/headscale", readOnly: true },
        ...secrets.volumes,
      ],
      tmpfs: [{ path: "/var/lib/headscale" }, { path: "/var/run/headscale" }],
      labels: {
        ...secrets.labels,
        ...Record.fromEntries(
          Arr.map(
            files,
            (file, index) => [`infra-as-effect.file-${index}-sha256`, file.sha256] as const,
          ),
        ),
      },
      start: true,
    });
  });

/** Makes a key for one login with `tag`, and Headscale's user `owner` for it, through `run` on its target. */
export const authKey = <E>({
  run,
  tag,
}: {
  readonly run: (script: string) => Effect.Effect<string, E>;
  readonly tag: string;
}) =>
  run(
    `set -e
until docker exec ${name} headscale users list >/dev/null 2>&1; do
  [ "$(docker inspect --format '{{.State.Running}}' ${name})" = true ] || { docker logs ${name} >&2; exit 1; }
  sleep 0.5
done
docker exec ${name} headscale users list | grep -qw owner || docker exec ${name} headscale users create owner >/dev/null
key=$(docker exec ${name} headscale preauthkeys create --user 1 --tags ${tag} --expiration 3h)
key=$(printf '%s\n' "$key" | tail -n 1)
[ -n "$key" ] || { echo "headscale made no key" >&2; exit 1; }
printf '%s' "$key"`,
  ).pipe(Effect.map(Str.trim));
