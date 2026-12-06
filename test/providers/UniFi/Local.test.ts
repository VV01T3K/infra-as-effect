// The UniFi resources local, on the in-memory router: what `alchemy dev` runs. Nothing here reaches a router.
import * as Test from "@alchemy.run/test/Bun";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as UniFi from "../../../src/providers/UniFi/index.ts";
import * as Refusing from "./Refusing.ts";
import { scenarios } from "./scenarios.ts";

const router = Refusing.make();

const { test } = Test.make({
  providers: UniFi.providers().pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(UniFi.LocalRouterOptions, { router }),
        // The local providers never call a router; were one called, a closed port answers.
        Layer.succeed(UniFi.RouterConnection, {
          url: "https://127.0.0.1:1",
          certificate: "",
          apiKey: Redacted.make(""),
          login: { username: "", password: Redacted.make("") },
        }),
      ),
    ),
  ),
  dev: true,
  sidecar: false,
});

scenarios({ test, fake: Effect.succeed(router), timeout: 30_000 });
