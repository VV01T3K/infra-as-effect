import * as Tailscale from "@distilled.cloud/tailscale";
import * as TailscaleCredentials from "@distilled.cloud/tailscale/Credentials";
import * as DeployRetry from "alchemy/DeployRetry";
import * as Effect from "effect/Effect";
import { Credentials } from "./Credentials.ts";
import { AuthKeyNotMade } from "./Errors.ts";

/**
 * A key that logs one node in with `tags`, once, within ten minutes, with nobody asked to approve it. The node stays
 * when it is offline, and stays logged in when the key expires.
 */
export const authKey = Effect.fn("Tailscale.authKey")(
  function* (tags: ReadonlyArray<string>) {
    const { clientSecret, ...api } = yield* yield* Credentials;
    // Tailscale reads the client's ID from the secret, as its own `tailscale up` counts on, and ignores this one.
    const client = yield* TailscaleCredentials.makeClientCredentials({
      clientId: "in-the-secret",
      clientSecret,
      ...api,
    });
    const made = yield* Tailscale.createKey({
      tailnet: "-",
      description: "infra-as-effect",
      expirySeconds: 600,
      capabilities: {
        devices: {
          create: { reusable: false, ephemeral: false, preauthorized: true, tags: [...tags] },
        },
      },
    }).pipe(
      Effect.provideService(TailscaleCredentials.Credentials, client),
      Effect.mapError((error) =>
        AuthKeyNotMade.make({ reason: `${error.name}: ${error.message}` }),
      ),
    );
    if (made.key === undefined) {
      return yield* AuthKeyNotMade.make({ reason: "the answer has no key" });
    }
    return made.key;
  },
  Effect.provideService(Tailscale.Retry.Retry, DeployRetry.policy),
);
