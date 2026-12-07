import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";

/** Where the live router is and how to log in to it. */
export interface Connection {
  /** The router's address, `https://<address>`: no proxy, no name another server could answer for. */
  readonly url: string;
  /**
   * The certificate the router presents (PEM): the only one trusted, and its public key the only one accepted.
   * A router that makes a new one (a reset) needs this updated first.
   */
  readonly certificate: string;
  /** The site's internal name, as the classic API knows it. @default "default" */
  readonly site?: string;
  /** A key of the Integration API (Settings → Control Plane → Integrations): networks, zones, policies. */
  readonly apiKey: Redacted.Redacted;
  /**
   * A local account of the router: the classic API, the only one that sets clients' fixed addresses (the
   * Integration API has no call for them).
   */
  readonly login: { readonly username: string; readonly password: Redacted.Redacted };
}

/** The live router's connection, resolved on the first call to it, never while the providers are built. */
export class Credentials extends Context.Service<Credentials, Effect.Effect<Connection>>()(
  "infra-as-effect/providers/UniFi/Credentials",
) {}
