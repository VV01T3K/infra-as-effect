// Remote access: interloper, the tailnet's way into the lab's networks, and an exit. After `stacks/access.ts`.
//
// Environment: BAO_ADDR and BAO_TOKEN (stacks/live.ts). In OpenBao's kv/services/tailscale, put there by the owner:
// `clientSecret`, of an OAuth client with one scope, write for auth keys (`auth_keys`), and one tag, `Live.tailnet`'s.
// The tailnet's policy, set in Tailscale's console before the client, has to have that tag and approve its routes and
// exit node (`policy` in src/Tailscale/Policy.ts).
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Live from "../src/Lab/Live.ts";
import { readSecret } from "../src/Lab/Secret.ts";
import * as Host from "../src/providers/Host/index.ts";
import { OpenBaoClient } from "../src/providers/OpenBao/Client.ts";
import * as TailscaleProvider from "../src/providers/Tailscale/index.ts";
import { Tailscale } from "../src/Tailscale/index.ts";
import { guests, liveLogins, openBaoClient, state } from "./live.ts";

/** Read only when the node has to log in. */
const credentials = Layer.effect(
  TailscaleProvider.Credentials,
  OpenBaoClient.pipe(
    Effect.map((bao) =>
      readSecret("services/tailscale", ["clientSecret"]).pipe(
        Effect.map((value) => ({ clientSecret: value("clientSecret") })),
        Effect.provideService(OpenBaoClient, bao),
        Effect.orDie,
      ),
    ),
  ),
).pipe(Layer.provide(openBaoClient));

export default Alchemy.Stack(
  "tailscale",
  {
    providers: Layer.mergeAll(Host.providers(), TailscaleProvider.providers()).pipe(
      Layer.provide([liveLogins, credentials]),
    ),
    state,
  },
  Tailscale("interloper", {
    guest: { host: guests.interloper.address },
    hostname: "interloper",
    ...Live.tailnet,
  }),
);
