import { CloudflareEnvironment, Providers } from "@alchemy.run/cloudflare";
import * as Access from "@alchemy.run/cloudflare/Access";
import * as Dns from "@alchemy.run/cloudflare/DNS";
import * as Ruleset from "@alchemy.run/cloudflare/Ruleset";
import * as Tunnel from "@alchemy.run/cloudflare/Tunnel";
import * as Zone from "@alchemy.run/cloudflare/Zone";
import * as CloudflareCredentials from "@distilled.cloud/cloudflare/Credentials";
import { Retry } from "@distilled.cloud/cloudflare/Retry";
import * as DeployRetry from "alchemy/DeployRetry";
import * as Provider from "alchemy/Provider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import { Credentials } from "./Credentials.ts";

/**
 * What Alchemy's Cloudflare providers call the API with: the token and the account, as lazy as `Credentials`, an
 * HTTP client and Alchemy's deploy retries.
 */
const api = Layer.mergeAll(
  Layer.effectContext(
    Effect.gen(function* () {
      const credentials = yield* Credentials;
      return Context.make(
        CloudflareCredentials.Credentials,
        Effect.map(credentials, (connection) =>
          CloudflareCredentials.apiTokenCredentials({
            apiToken: connection.apiToken,
            accountId: connection.accountId,
            ...(connection.apiBaseUrl === undefined ? {} : { apiBaseUrl: connection.apiBaseUrl }),
          }),
        ),
      ).pipe(
        Context.add(
          CloudflareEnvironment,
          Effect.map(credentials, (connection) => ({
            type: "apiToken" as const,
            apiToken: connection.apiToken,
            accountId: connection.accountId,
            source: { type: "env" as const },
          })),
        ),
      );
    }),
  ),
  FetchHttpClient.layer,
  Layer.succeed(Retry, DeployRetry.policy),
);

/**
 * Alchemy's tunnel, tunnel configuration, DNS record, ruleset, Access application and zone providers on
 * `Credentials`, without the rest of its Cloudflare package (some 300 providers, Docker, ACME and a login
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
