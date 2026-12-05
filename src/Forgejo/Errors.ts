// What the Forgejo resources fail with: one tag per failure that happens in practice (Alchemy's "Typed Error
// Doctrine"). Refused and missing are never the same thing: something the login may not read is not gone, so nothing
// plans its creation or deletion from it (infra-as-script lost every LXC guest to that mistake with Proxmox VE).
import * as Schema from "effect/Schema";

/** Forgejo did not answer: refused, no route, a TLS failure, or no answer in time. */
export class ForgejoUnreachable extends Schema.TaggedError<
  ForgejoUnreachable,
  { readonly brand: unique symbol }
>()("ForgejoUnreachable", {
  url: Schema.String,
  operation: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `Forgejo at ${this.url} did not answer ${this.operation}: ${this.reason}`;
  }
}

/** Forgejo refused the login or the call (401 or 403). Raised for reads too: what it refuses is not missing. */
export class ForgejoForbidden extends Schema.TaggedError<
  ForgejoForbidden,
  { readonly brand: unique symbol }
>()("ForgejoForbidden", {
  url: Schema.String,
  operation: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `Forgejo at ${this.url} refused ${this.operation}: ${this.reason}`;
  }
}

/**
 * The login is not a site administrator. Forgejo answers 404 for a private repository a login may not see, so only an
 * administrator's "not found" means the thing is gone; the resources refuse to run as anyone else.
 */
export class ForgejoNotAdmin extends Schema.TaggedError<
  ForgejoNotAdmin,
  { readonly brand: unique symbol }
>()("ForgejoNotAdmin", {
  url: Schema.String,
  username: Schema.String,
}) {
  override get message(): string {
    return `Forgejo at ${this.url}: ${this.username} is not a site administrator, so a missing answer could be a hidden one`;
  }
}

/** Forgejo, as an administrator sees it, has nothing there. Each read that can find nothing turns it into `undefined`. */
export class ForgejoNotFound extends Schema.TaggedError<
  ForgejoNotFound,
  { readonly brand: unique symbol }
>()("ForgejoNotFound", {
  url: Schema.String,
  operation: Schema.String,
}) {
  override get message(): string {
    return `Forgejo at ${this.url} has nothing for ${this.operation}`;
  }
}

/** A call failed for another reason than reachability, permissions or a missing thing. */
export class ForgejoRequestFailed extends Schema.TaggedError<
  ForgejoRequestFailed,
  { readonly brand: unique symbol }
>()("ForgejoRequestFailed", {
  url: Schema.String,
  operation: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `Forgejo at ${this.url}: ${this.operation} failed: ${this.reason}`;
  }
}

/** Something this resource did not make holds its name: taking it over or removing it is the owner's call. */
export class ForgejoNameTaken extends Schema.TaggedError<
  ForgejoNameTaken,
  { readonly brand: unique symbol }
>()("ForgejoNameTaken", {
  url: Schema.String,
  what: Schema.String,
}) {
  override get message(): string {
    return `Forgejo at ${this.url}: ${this.what} exists and is not this resource's: remove or rename it first`;
  }
}

/** A prop has a value the resource cannot apply. Raised while planning, before anything changes. */
export class InvalidForgejoProps extends Schema.TaggedError<
  InvalidForgejoProps,
  { readonly brand: unique symbol }
>()("InvalidForgejoProps", {
  resourceType: Schema.String,
  prop: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `${this.resourceType}: ${this.prop}: ${this.reason}`;
  }
}

export type ForgejoError =
  | ForgejoUnreachable
  | ForgejoForbidden
  | ForgejoNotAdmin
  | ForgejoNotFound
  | ForgejoRequestFailed;
