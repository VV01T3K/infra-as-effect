// Smoke stack: proves the toolchain against this machine's Docker only. Touches no lab machine.
import * as Docker from "@alchemy.run/docker";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "infra-as-effect-smoke",
  {
    providers: Docker.providers(),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const network = yield* Docker.Network("smoke");
    return { network: network.name };
  }),
);
