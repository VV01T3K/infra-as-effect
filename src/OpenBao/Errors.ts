// What the OpenBao resources fail with: one tag per failure that happens in practice (Alchemy's "Typed Error
// Doctrine"). Forbidden and not-found are never the same thing: a mount, policy or role the token may not read is
// not gone, so nothing plans its creation or deletion (infra-as-script lost every LXC guest to that mistake with
// Proxmox VE, 2026-10-06).
import * as Arr from "effect/Array";
import * as Schema from "effect/Schema";

/**
 * The token may not do this. Raised for every refused call, reads included: something the token may not read is
 * not missing.
 */
export class OpenBaoForbidden extends Schema.TaggedError<
  OpenBaoForbidden,
  { readonly brand: unique symbol }
>()("OpenBaoForbidden", {
  operation: Schema.String,
  /** The API path, below `/v1/`. */
  path: Schema.String,
}) {
  override get message(): string {
    return `OpenBao refused ${this.operation} (${this.path}): permission denied`;
  }
}

/**
 * Nothing is at the path. Each read that can find nothing turns this into `undefined`; elsewhere it is a failure
 * like any other.
 */
export class OpenBaoNotFound extends Schema.TaggedError<
  OpenBaoNotFound,
  { readonly brand: unique symbol }
>()("OpenBaoNotFound", {
  operation: Schema.String,
  path: Schema.String,
}) {
  override get message(): string {
    return `OpenBao has nothing at ${this.path} (${this.operation})`;
  }
}

/** A call failed for another reason than permissions or a missing path, or OpenBao could not be reached. */
export class OpenBaoRequestFailed extends Schema.TaggedError<
  OpenBaoRequestFailed,
  { readonly brand: unique symbol }
>()("OpenBaoRequestFailed", {
  operation: Schema.String,
  path: Schema.String,
  /** The HTTP status; absent when no response came. */
  status: Schema.optional(Schema.Int),
  /** What OpenBao answered (its `errors`), or why no answer came. */
  reason: Schema.String,
}) {
  override get message(): string {
    const status = this.status === undefined ? "" : ` (HTTP ${this.status})`;
    return `OpenBao: ${this.operation} (${this.path}) failed${status}: ${this.reason}`;
  }
}

/** A response did not have the shape this provider reads. */
export class OpenBaoUnexpectedResponse extends Schema.TaggedError<
  OpenBaoUnexpectedResponse,
  { readonly brand: unique symbol }
>()("OpenBaoUnexpectedResponse", {
  operation: Schema.String,
  path: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `OpenBao: could not read the answer to ${this.operation} (${this.path}): ${this.reason}`;
  }
}

/** A prop has a value the resource cannot apply. Raised while planning, before anything changes. */
export class InvalidOpenBaoProps extends Schema.TaggedError<
  InvalidOpenBaoProps,
  { readonly brand: unique symbol }
>()("InvalidOpenBaoProps", {
  resourceType: Schema.String,
  prop: Schema.String,
  message: Schema.String,
}) {}

/**
 * The path holds an engine or auth method of another type. Changing it would delete what it holds (disabling a
 * secrets engine deletes its secrets), so it is left to a person.
 */
export class MountTypeMismatch extends Schema.TaggedError<
  MountTypeMismatch,
  { readonly brand: unique symbol }
>()("MountTypeMismatch", {
  path: Schema.String,
  expected: Schema.String,
  found: Schema.String,
}) {
  override get message(): string {
    return `${this.path}/ in OpenBao is ${this.found}, not ${this.expected}; change it by hand (disabling it deletes what it holds)`;
  }
}

/**
 * An SSH engine holds more than one CA. Machines trust one; which one signs is up to the default issuer, so the
 * extra ones are for a person to remove.
 */
export class SeveralSshCas extends Schema.TaggedError<
  SeveralSshCas,
  { readonly brand: unique symbol }
>()("SeveralSshCas", {
  mount: Schema.String,
  issuers: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return `${this.mount}/ in OpenBao holds ${this.issuers.length} CAs (${Arr.join(this.issuers, ", ")}); delete the extra ones by hand (${this.mount}/issuer/<id>)`;
  }
}

export type OpenBaoError =
  | OpenBaoForbidden
  | OpenBaoNotFound
  | OpenBaoRequestFailed
  | OpenBaoUnexpectedResponse;
