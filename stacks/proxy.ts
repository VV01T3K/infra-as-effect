// How every request enters the lab, on zoltan (`LabProxy`): after `stacks/access.ts`. OpenBao is reached through it.
//
// Environment: BAO_ADDR and BAO_TOKEN (stacks/live.ts). In OpenBao's kv/services/cloudflare, put there by the owner:
// `accountId`; `apiToken`, a token for Cloudflare Tunnel (edit) and wsiwiec.com's DNS (edit) and zone (read); and
// `dnsToken`, a token for wsiwiec.com's DNS (edit) alone, which Traefik keeps on zoltan.
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Guests from "../src/Guests/index.ts";
import * as Live from "../src/Lab/Live.ts";
import { cloudflareCredentials, LabProxy } from "../src/Lab/Proxy.ts";
import * as Cloudflare from "../src/providers/Cloudflare/index.ts";
import * as DockerSsh from "../src/providers/Docker/index.ts";
import * as Host from "../src/providers/Host/index.ts";
import {
  base,
  dockerConfig,
  guests,
  liveLogins,
  openBaoClient,
  openBaoProviders,
  secrets,
  state,
} from "./live.ts";

export default Alchemy.Stack(
  "proxy",
  {
    providers: Layer.mergeAll(
      Host.providers(),
      DockerSsh.providers(),
      openBaoProviders,
      Cloudflare.providers().pipe(
        Layer.provide(cloudflareCredentials.pipe(Layer.provide(openBaoClient))),
      ),
    ).pipe(Layer.provide([liveLogins, dockerConfig]), Layer.orDie),
    state,
    secrets: secrets("services/cloudflare", ["dnsToken"]),
  },
  Effect.gen(function* () {
    const { core, access } = yield* base;
    const dnsToken = yield* Config.Redacted("dnsToken");
    return yield* LabProxy("proxy", {
      target: yield* Guests.target("zoltan-engine", guests.zoltan.address),
      inventory: Live.inventory(access.certificates.ca),
      access,
      acme: {
        server: "https://acme-v02.api.letsencrypt.org/directory",
        dns: { provider: "cloudflare", apiToken: dnsToken },
      },
      networks: [core.openbao.network],
      edge: Live.edge,
      ingress: Live.ingress,
    });
  }).pipe(Effect.orDie),
);
