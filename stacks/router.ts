// The router (UniFi UCG Ultra): networks with DHCP, firewall zone and policies, switch ports and fixed addresses
// (`Live.routerSettings`, which also says what stays set by hand). It needs no other stack: every guest is behind it.
//
// Environment, from the owner's password manager: UNIFI_API_KEY, a key of its Integration API (Settings, Control Plane,
// Integrations), and UNIFI_USERNAME and UNIFI_PASSWORD, a local account of it (what for: src/providers/UniFi/Credentials.ts).
import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Live from "../src/Lab/Live.ts";
import * as UniFi from "../src/providers/UniFi/index.ts";
import { Router } from "../src/Router/index.ts";
import { state } from "./live.ts";

/** The router at its own address, with the login from the environment. */
const credentials = Layer.succeed(
  UniFi.Credentials,
  Effect.gen(function* () {
    return {
      url: `https://${Live.router.address}`,
      certificate: Live.router.ca,
      apiKey: yield* Config.Redacted("UNIFI_API_KEY"),
      login: {
        username: yield* Config.String("UNIFI_USERNAME"),
        password: yield* Config.Redacted("UNIFI_PASSWORD"),
      },
    };
  }).pipe(Effect.orDie),
);

export default Alchemy.Stack(
  "router",
  {
    providers: UniFi.providers().pipe(
      Layer.provide([
        credentials,
        // `alchemy dev`'s router; a deploy calls the real one.
        Layer.sync(UniFi.LocalRouterOptions, () => ({ router: UniFi.Fake.make() })),
      ]),
    ),
    state,
  },
  // The router is never built from nothing: what it has is taken over.
  Router("router", Live.routerSettings).pipe(adopt(true)),
);
