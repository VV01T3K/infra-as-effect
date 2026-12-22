// Remote access: interloper, the tailnet's way into the lab's networks, and an exit. After `stacks/access.ts`.
//
// Environment: BAO_ADDR and BAO_TOKEN (stacks/live.ts). In OpenBao's kv/services/tailscale, put there by the owner:
// `authKey`, a reusable, pre-approved auth key with the tag below. The tailnet's policy, set in Tailscale's console,
// has to approve that tag's routes and exit node (`policy` in src/Tailscale/Policy.ts).
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Live from "../src/Lab/Live.ts";
import * as Host from "../src/providers/Host/index.ts";
import * as TailscaleProvider from "../src/providers/Tailscale/index.ts";
import { Tailscale } from "../src/Tailscale/index.ts";
import { guests, liveLogins, secret, state } from "./live.ts";

export default Alchemy.Stack(
  "tailscale",
  {
    providers: Layer.mergeAll(Host.providers(), TailscaleProvider.providers()).pipe(
      Layer.provide(liveLogins),
    ),
    state,
  },
  Effect.gen(function* () {
    const tailscale = yield* secret("services/tailscale", ["authKey"]);
    yield* Tailscale("interloper", {
      guest: { host: guests.interloper.address },
      hostname: "interloper",
      authKey: tailscale("authKey"),
      ...Live.tailnet,
    });
  }).pipe(Effect.orDie),
);
