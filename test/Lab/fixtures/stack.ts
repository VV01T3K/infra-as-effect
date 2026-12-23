// The stack Deploy.test.ts deploys with the alchemy CLI: it takes `key` from OpenBao's `services/other`, as a live one
// takes its secrets, and FIXTURE_KEYS names the ones to ask for.
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Str from "effect/String";
import { secrets, state } from "../../../stacks/live.ts";

export default Alchemy.Stack(
  "iae-secrets",
  {
    providers: Layer.empty,
    state,
    secrets: secrets("services/other", Str.split(",")(Bun.env["FIXTURE_KEYS"] ?? "")),
  },
  Effect.gen(function* () {
    const key = yield* Config.Redacted("key");
    return { length: `${Redacted.value(key).length} characters` };
  }),
);
