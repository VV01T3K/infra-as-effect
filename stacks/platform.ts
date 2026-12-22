// The public apps' guest, mantis (`LabPlatform`): after `stacks/access.ts`. Its output is what an app's own deploy reads
// (src/Platform/Contract.ts), so the stack is the contract's `Platform`.
//
// Environment: BAO_ADDR and BAO_TOKEN (stacks/live.ts).
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Guests from "../src/Guests/index.ts";
import * as Live from "../src/Lab/Live.ts";
import { LabPlatform } from "../src/Lab/Platform.ts";
import { Platform } from "../src/Platform/Contract.ts";
import * as DockerSsh from "../src/providers/Docker/index.ts";
import * as Host from "../src/providers/Host/index.ts";
import { base, dockerConfig, guests, liveLogins, openBaoProviders, state } from "./live.ts";

export default Platform.make(
  {
    providers: Layer.mergeAll(Host.providers(), DockerSsh.providers(), openBaoProviders).pipe(
      Layer.provide([liveLogins, dockerConfig]),
      Layer.orDie,
    ),
    state,
  },
  Effect.gen(function* () {
    const { access } = yield* base;
    return yield* LabPlatform("platform", {
      target: yield* Guests.target("mantis-engine", guests.mantis.address),
      address: guests.mantis.address,
      serverName: Live.serviceNames.appsProxy,
      front: guests.zoltan.address,
      domains: Live.domains,
      access,
      openBaoAddress: Live.openBaoAddress,
    });
  }).pipe(Effect.orDie),
);
