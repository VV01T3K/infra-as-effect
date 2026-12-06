import * as Context from "effect/Context";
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
>()("infra-as-effect/providers/Cloudflare/Connection/CloudflareConnection") {}
