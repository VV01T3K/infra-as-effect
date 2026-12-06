import { adopt } from "alchemy/AdoptPolicy";
import * as Namespace from "alchemy/Namespace";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as AptSource from "../lib/AptSource.ts";
import * as Host from "../providers/Host/index.ts";
import * as TailscaleProvider from "../providers/Tailscale/index.ts";
import { directory, type Target, type Value } from "../Target.ts";
import { tailscaleSigningKey } from "./Key.ts";

export interface TailscaleProps {
  /** The router's guest (Debian), with `/dev/net/tun`. */
  readonly guest: Pick<Target, "host">;
  /** Its name in the tailnet. */
  readonly hostname: string;
  /**
   * A reusable, pre-approved auth key that gives the node `tags`, from OpenBao (`kv/services/tailscale`). A rebuilt
   * guest logs in with it as a new node; the tailnet's `autoApprovers` approve its routes (`policy`). The old node
   * stays, offline and holding the name, until it is removed from the tailnet.
   */
  readonly authKey: Value<Redacted.Redacted>;
  readonly tags: ReadonlyArray<string>;
  readonly routes: ReadonlyArray<string>;
  /** @default false */
  readonly exitNode?: boolean;
  /** The control plane, when not Tailscale's. */
  readonly loginServer?: string;
}

const managedBy = "src/Tailscale/Tailscale.ts";

/**
 * A Tailscale subnet router (and exit node) on `guest`: tailscaled from Tailscale's source, forwarding on, the node
 * logged in with a tagged auth key. Nothing on the guest has to survive a rebuild.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const Tailscale = (id: string, props: TailscaleProps) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const host = props.guest.host;
      const source = yield* Host.File("source", {
        host,
        path: "/etc/apt/sources.list.d/tailscale.sources",
        content: AptSource.render({
          uris: "https://pkgs.tailscale.com/stable/debian",
          suites: "trixie",
          components: "main",
          key: tailscaleSigningKey,
          managedBy,
        }),
      });
      const tailscale = yield* Host.Package("package", { host: source.host, name: "tailscale" });
      // The package enables and starts it: taking it over is an adoption.
      const tailscaled = yield* Host.Service("tailscaled", {
        host: tailscale.host,
        name: "tailscaled",
      }).pipe(adopt(true));

      // Routes and the exit node forward for others.
      const sysctl = yield* Host.File("forwarding", {
        host,
        path: "/etc/sysctl.d/99-tailscale.conf",
        content: `# Managed by infra-as-effect (${managedBy}).\nnet.ipv4.ip_forward = 1\nnet.ipv6.conf.all.forwarding = 1\n`,
      });
      const forwarding = yield* Host.Command("forwarding-now", {
        host: sysctl.host,
        run: "sysctl -q -p /etc/sysctl.d/99-tailscale.conf",
        check: `[ "$(sysctl -n net.ipv4.ip_forward)" = 1 ] && [ "$(sysctl -n net.ipv6.conf.all.forwarding)" = 1 ]`,
        undo: "sysctl -q -w net.ipv4.ip_forward=0 net.ipv6.conf.all.forwarding=0",
      });

      const dir = yield* directory("directory", props.guest, "/etc/infra-as-effect");
      const key = yield* Host.File("auth-key", {
        host: dir.host,
        path: "/etc/infra-as-effect/tailscale-auth-key",
        content: props.authKey,
        mode: "0600",
      });
      const node = yield* TailscaleProvider.Node("node", {
        host: Output.map(Output.all(tailscaled.host, forwarding.host, key.host), () => host),
        hostname: props.hostname,
        authKeyFile: key.path,
        tags: props.tags,
        routes: props.routes,
        exitNode: props.exitNode ?? false,
        ...(props.loginServer === undefined ? {} : { loginServer: props.loginServer }),
      });
      return { node };
    }),
  );
