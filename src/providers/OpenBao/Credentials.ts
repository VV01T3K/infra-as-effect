import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";

export interface Connection {
  /** OpenBao's address, as `https://<host>:8200` (`http://` only for a dev server). */
  readonly address: string;
  /** The token every call sends: a scoped login's, never a root token. Never written to state. */
  readonly token: Redacted.Redacted;
}

/** The connection the next call uses. An effect, so a stack can log in, renew or switch tokens between calls. */
export class Credentials extends Context.Service<Credentials, Effect.Effect<Connection>>()(
  "infra-as-effect/providers/OpenBao/Credentials",
) {}
