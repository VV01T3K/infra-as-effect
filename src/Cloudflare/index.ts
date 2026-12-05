// The Cloudflare resources the edge uses (Components/Edge.ts): Alchemy's own, registered without the rest of its
// Cloudflare package (some 300 providers, with Docker, ACME and its login store). The account and the API token come
// from the stack, as `CloudflareConnection`; tests point `apiBaseUrl` at a fake of the API.
import { CloudflareEnvironment, Providers } from "@alchemy.run/cloudflare";
import * as Access from "@alchemy.run/cloudflare/Access";
import * as Dns from "@alchemy.run/cloudflare/DNS";
import * as Ruleset from "@alchemy.run/cloudflare/Ruleset";
import * as Tunnel from "@alchemy.run/cloudflare/Tunnel";
import * as Zone from "@alchemy.run/cloudflare/Zone";
import * as Credentials from "@distilled.cloud/cloudflare/Credentials";
import * as Provider from "alchemy/Provider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";

/** The Cloudflare account the edge is in, and a token that may edit its tunnels, Access, and the zone. */
export class CloudflareConnection extends Context.Service<
  CloudflareConnection,
  {
    readonly accountId: string;
    readonly apiToken: Redacted.Redacted;
    /** @default "https://api.cloudflare.com/client/v4" */
    readonly apiBaseUrl?: string;
  }
>()("infra-as-effect/Cloudflare/CloudflareConnection") {}

/** The token, the account and an HTTP client: what Alchemy's Cloudflare providers call the API with. */
const api = Layer.unwrap(
  Effect.gen(function* () {
    const connection = yield* CloudflareConnection;
    return Layer.mergeAll(
      Credentials.fromApiToken({
        apiToken: connection.apiToken,
        accountId: connection.accountId,
        ...(connection.apiBaseUrl === undefined ? {} : { apiBaseUrl: connection.apiBaseUrl }),
      }),
      Layer.succeed(
        CloudflareEnvironment,
        Effect.succeed({
          type: "apiToken" as const,
          apiToken: connection.apiToken,
          accountId: connection.accountId,
          source: { type: "env" as const },
        }),
      ),
      FetchHttpClient.layer,
    );
  }),
);

/** Registers the tunnel, DNS record, ruleset, Access application and zone providers, on `CloudflareConnection`. */
export const providers = Layer.effect(
  Providers,
  Provider.collection([Tunnel.Tunnel, Dns.Record, Ruleset.Ruleset, Access.Application, Zone.Zone]),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      Tunnel.TunnelProvider(),
      Dns.RecordProvider(),
      Ruleset.RulesetProvider(),
      Access.ApplicationProvider(),
      Zone.ZoneProvider(),
    ),
  ),
  // Merged, not only provided: the providers read the account and call the API while they run, in the stack's
  // context (as Alchemy's own Cloudflare.providers() does).
  Layer.provideMerge(api),
);
