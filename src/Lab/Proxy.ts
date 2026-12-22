import { adopt } from "alchemy/AdoptPolicy";
import type { Input } from "alchemy/Input";
import * as Namespace from "alchemy/Namespace";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import type * as Inventory from "../Inventory.ts";
import * as Cloudflare from "../providers/Cloudflare/index.ts";
import * as OpenBao from "../providers/OpenBao/index.ts";
import { CrowdSec } from "../Proxy/CrowdSec.ts";
import { Edge, type EdgeRecord } from "../Proxy/Edge.ts";
import { type Acme, Traefik, type TraefikTunnel } from "../Proxy/Traefik.ts";
import type { Target } from "../Target.ts";
import type { AccessOutput } from "./Access.ts";
import { readSecret } from "./Secret.ts";

export interface LabProxyProps {
  /** The machine every route enters the lab at. */
  readonly target: Target;
  readonly inventory: Inventory.Checked;
  /** What `Access` returned, once deployed. */
  readonly access: AccessOutput;
  readonly acme: Acme;
  /** Docker networks of the target with backends on them (`Inventory`'s `container`), or the ACME server. */
  readonly networks: ReadonlyArray<Input<string>>;
  /** Cloudflare's side: the zone of the public domain, the tunnel's name, and records besides the routes'. */
  readonly edge: {
    readonly zone: string;
    readonly tunnel: string;
    readonly records?: ReadonlyArray<EdgeRecord>;
  };
  /** The tunnel's private network on the target. */
  readonly ingress: Omit<TraefikTunnel, "token">;
  /** For stages with no way out (`CrowdSecProps.offline`). @default false */
  readonly offline?: boolean;
}

/**
 * How every request enters the lab: Cloudflare's edge with the tunnel for the public routes, CrowdSec, and Traefik.
 * The key Traefik asks CrowdSec with is made in OpenBao.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const LabProxy = (id: string, props: LabProxyProps) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const { target, inventory, ingress } = props;
      const edge = yield* Edge("edge", { ...props.edge, inventory, origin: ingress.proxy });
      // Kept when it is there: OpenBao's backup brings it back before this stack.
      const secrets = yield* OpenBao.GeneratedSecret("secrets", {
        mount: props.access.kv,
        path: "services/crowdsec",
        keys: { bouncerKey: {} },
      }).pipe(adopt(true));
      const crowdsec = yield* CrowdSec("crowdsec", {
        target,
        bouncerKey: secrets.values.pipe(
          Output.mapEffect((values) =>
            Effect.fromNullishOr(values["bouncerKey"]).pipe(Effect.orDie),
          ),
        ),
        offline: props.offline ?? false,
      });
      const traefik = yield* Traefik("traefik", {
        target,
        inventory,
        acme: props.acme,
        crowdsec: crowdsec.bouncer,
        networks: props.networks,
        tunnel: { ...ingress, token: edge.tunnel.token },
      });
      return { traefik: traefik.container.name };
    }),
  );

/** Cloudflare's token in OpenBao, for `Cloudflare.providers`: read at each call. The owner puts it there. */
export const cloudflareCredentials = Layer.effect(
  Cloudflare.Credentials,
  OpenBao.OpenBaoClient.pipe(
    Effect.map((bao) =>
      readSecret("services/cloudflare", ["accountId", "apiToken"]).pipe(
        Effect.map((value) => ({
          accountId: Redacted.value(value("accountId")),
          apiToken: value("apiToken"),
        })),
        Effect.provideService(OpenBao.OpenBaoClient, bao),
        Effect.orDie,
      ),
    ),
  ),
);
