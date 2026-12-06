import * as Schema from "effect/Schema";

/** A prop has a value the resource cannot apply. Raised while planning, before anything changes. */
export class InvalidPdmProps extends Schema.TaggedError<
  InvalidPdmProps,
  { readonly brand: unique symbol }
>()("InvalidPdmProps", {
  prop: Schema.String,
  message: Schema.String,
}) {}

/** PDM's admin command failed, or printed something this provider cannot read. */
export class PdmCommandFailed extends Schema.TaggedError<
  PdmCommandFailed,
  { readonly brand: unique symbol }
>()("PdmCommandFailed", {
  host: Schema.String,
  command: Schema.String,
  output: Schema.String,
}) {
  override get message(): string {
    return `on ${this.host}, \`${this.command}\` failed: ${this.output}`;
  }
}
