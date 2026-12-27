import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";

/** Tailscale's API, as an OAuth client with the scope `auth_keys` for the nodes' tags. */
export interface Connection {
  /** The client's secret. It doesn't expire, and names its client. */
  readonly clientSecret: Redacted.Redacted;
  /** @default "https://api.tailscale.com/api/v2" */
  readonly apiBaseUrl?: string;
}

/** The connection, resolved when a node has to log in, never while the providers are built. */
export class Credentials extends Context.Service<Credentials, Effect.Effect<Connection>>()(
  "infra-as-effect/providers/Tailscale/Credentials",
) {}
