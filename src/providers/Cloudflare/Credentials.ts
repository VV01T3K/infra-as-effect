import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";

/** The Cloudflare account the edge is in, and a token that may edit its tunnels, Access, and the zone. */
export interface Connection {
  readonly accountId: string;
  readonly apiToken: Redacted.Redacted;
  /** @default "https://api.cloudflare.com/client/v4" */
  readonly apiBaseUrl?: string;
}

/** The connection, resolved on the first API call, never while the providers are built. */
export class Credentials extends Context.Service<Credentials, Effect.Effect<Connection>>()(
  "infra-as-effect/providers/Cloudflare/Credentials",
) {}
