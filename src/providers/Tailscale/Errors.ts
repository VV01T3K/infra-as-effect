import * as Schema from "effect/Schema";

/** A prop has a value the resource cannot apply. Raised while planning, before anything changes. */
export class InvalidTailscaleProps extends Schema.TaggedError<
  InvalidTailscaleProps,
  { readonly brand: unique symbol }
>()("InvalidTailscaleProps", {
  prop: Schema.String,
  message: Schema.String,
}) {}

/** `tailscale` failed, or printed something this provider cannot read. */
export class TailscaleCommandFailed extends Schema.TaggedError<
  TailscaleCommandFailed,
  { readonly brand: unique symbol }
>()("TailscaleCommandFailed", {
  host: Schema.String,
  command: Schema.String,
  output: Schema.String,
}) {
  override get message(): string {
    return `on ${this.host}, \`${this.command}\` failed: ${this.output}`;
  }
}

/** Tailscale made no auth key: it refused the OAuth client, its scope or its tags, or didn't answer. */
export class AuthKeyNotMade extends Schema.TaggedError<
  AuthKeyNotMade,
  { readonly brand: unique symbol }
>()("AuthKeyNotMade", { reason: Schema.String }) {
  override get message(): string {
    return `Tailscale made no auth key: ${this.reason}`;
  }
}

/** The node runs, but not as asked: its tags come from the auth key, or the control plane changed a setting. */
export class NodeNotAsAsked extends Schema.TaggedError<
  NodeNotAsAsked,
  { readonly brand: unique symbol }
>()("NodeNotAsAsked", {
  host: Schema.String,
  problem: Schema.String,
}) {
  override get message(): string {
    return `on ${this.host}, the Tailscale node ${this.problem}`;
  }
}
