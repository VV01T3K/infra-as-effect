import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";

/**
 * The administrator the resources log in as, on every node. A new node must start with the same password
 * (`DNS_SERVER_ADMIN_PASSWORD`): joining replaces its users with the primary's.
 */
export interface Login {
  readonly username: string;
  readonly password: Redacted.Redacted;
  /** The CA the nodes' certificates come from (PEM). @default the CAs this computer trusts */
  readonly ca?: string;
}

/** The login, resolved when a node is called, never while the providers are built. */
export class Credentials extends Context.Service<Credentials, Effect.Effect<Login>>()(
  "infra-as-effect/providers/Technitium/Credentials",
) {}
