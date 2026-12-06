import { CloudflareEnvironment, Providers } from "@alchemy.run/cloudflare";
import * as Access from "@alchemy.run/cloudflare/Access";
import * as Dns from "@alchemy.run/cloudflare/DNS";
import * as Ruleset from "@alchemy.run/cloudflare/Ruleset";
import * as Tunnel from "@alchemy.run/cloudflare/Tunnel";
import * as Zone from "@alchemy.run/cloudflare/Zone";
import * as Credentials from "@distilled.cloud/cloudflare/Credentials";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import { CloudflareConnection } from "./Connection.ts";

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

/**
 * Alchemy's tunnel, tunnel configuration, DNS record, ruleset, Access application and zone providers on
 * `CloudflareConnection`, without the rest of its Cloudflare package (some 300 providers, Docker, ACME and a login
 * store).
 */
export const providers = () =>
  Layer.effect(
    Providers,
    Provider.collection([
      Tunnel.Tunnel,
      Tunnel.Configuration,
      Dns.Record,
      Ruleset.Ruleset,
      Access.Application,
      Zone.Zone,
    ]),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        Tunnel.TunnelProvider(),
        Tunnel.ConfigurationProvider(),
        Dns.RecordProvider(),
        Ruleset.RulesetProvider(),
        Access.ApplicationProvider(),
        Zone.ZoneProvider(),
      ),
    ),
    // Merged, not only provided: the providers call the API while they run, in the stack's context.
    Layer.provideMerge(api),
  );
