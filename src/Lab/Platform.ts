import * as Namespace from "alchemy/Namespace";
import * as Effect from "effect/Effect";
import type * as Inventory from "../Inventory.ts";
import { AppsProxy } from "../Proxy/AppsProxy.ts";
import type { Target } from "../Target.ts";
import { type AccessOutput, serviceCertificate } from "./Access.ts";

export interface LabPlatformProps {
  /** The guest the public apps run on, and its address. */
  readonly target: Target;
  readonly address: string;
  /** The name the front proxy asks its proxy's certificate for (`Inventory`'s backend). */
  readonly serverName: string;
  /** The front proxy's address (zoltan's). */
  readonly front: string;
  readonly domains: Inventory.Inventory["domains"];
  /** What `Access` returned, once deployed. */
  readonly access: AccessOutput;
  /** OpenBao's address for the apps' deploys. */
  readonly openBaoAddress: string;
}

/** The public apps' guest: its proxy, and what an app needs to deploy onto it (`Platform.Outputs`). */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const LabPlatform = (id: string, props: LabPlatformProps) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const { target, address, access } = props;
      const tls = yield* serviceCertificate("certificate", {
        issuer: access.certificates,
        names: [props.serverName],
        addresses: [address],
      });
      const proxy = yield* AppsProxy("proxy", { target, tls, front: props.front });
      return {
        docker: `host=ssh://root@${address}`,
        network: proxy.network,
        domain: props.domains.public,
        scheme: "https" as const,
        router: proxy.router,
        secrets: { address: props.openBaoAddress, path: `${access.kv}/data/apps` },
      };
    }),
  );
