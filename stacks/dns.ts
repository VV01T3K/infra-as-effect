// The lab's DNS on zoltan and engi (`Dns`): after `stacks/access.ts`.
//
// Environment: BAO_ADDR and BAO_TOKEN (stacks/live.ts).
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Backups from "../src/Backups/Providers.ts";
import * as Guests from "../src/Guests/index.ts";
import { backupsOn } from "../src/Lab/Core.ts";
import { Dns, dnsCredentials } from "../src/Lab/Dns.ts";
import * as Live from "../src/Lab/Live.ts";
import { openBao } from "../src/Lab/Logins.ts";
import * as DockerSsh from "../src/providers/Docker/index.ts";
import * as Host from "../src/providers/Host/index.ts";
import * as OpenBao from "../src/providers/OpenBao/index.ts";
import * as Technitium from "../src/providers/Technitium/index.ts";
import { base, dockerConfig, guests, liveLogins, state } from "./live.ts";

export default Alchemy.Stack(
  "dns",
  {
    providers: Layer.mergeAll(
      Host.providers(),
      DockerSsh.providers(),
      Backups.providers(),
      OpenBao.providers(),
      Technitium.providers().pipe(
        Layer.provide(dnsCredentials.pipe(Layer.provide(OpenBao.OpenBaoClient.layer))),
      ),
    ).pipe(
      Layer.provide([liveLogins, dockerConfig, openBao]),
      Layer.provide(FetchHttpClient.layer),
      Layer.orDie,
    ),
    state,
  },
  Effect.gen(function* () {
    const { core, access } = yield* base;
    const server = (name: "zoltan" | "engi") =>
      Effect.gen(function* () {
        const { address } = guests[name];
        const target = yield* Guests.target(`${name}-engine`, address);
        return { name, address, backups: yield* backupsOn(core, name, target) };
      });
    return yield* Dns("dns", {
      domain: Live.dnsDomain,
      servers: [yield* server("zoltan"), yield* server("engi")],
      access,
      inventory: Live.inventory(access.certificates.ca),
      proxy: "zoltan",
      ...Live.dns,
    });
  }).pipe(Effect.orDie),
);
