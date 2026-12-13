import * as Arr from "effect/Array";
import * as Schema from "effect/Schema";

/** The router did not answer: refused, no route, or no answer in time. */
export class RouterUnreachable extends Schema.TaggedError<
  RouterUnreachable,
  { readonly brand: unique symbol }
>()("RouterUnreachable", {
  url: Schema.String,
  operation: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `the router at ${this.url} did not answer ${this.operation}: ${this.reason}`;
  }
}

/**
 * The server at the router's address did not present the pinned certificate: nothing was sent to it, the API key
 * and the login included.
 */
export class RouterCertificateRefused extends Schema.TaggedError<
  RouterCertificateRefused,
  { readonly brand: unique symbol }
>()("RouterCertificateRefused", {
  url: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `the server at ${this.url} did not present the router's pinned certificate (${this.reason}); nothing was sent to it`;
  }
}

/** The router refused the key, the login or the call. Raised for reads too: a refused read is not "absent". */
export class RouterForbidden extends Schema.TaggedError<
  RouterForbidden,
  { readonly brand: unique symbol }
>()("RouterForbidden", {
  operation: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `the router refused ${this.operation}: ${this.reason}`;
  }
}

/** The router refused a change because it clashes with another object (a name, a VLAN or a MAC in use). */
export class RouterConflict extends Schema.TaggedError<
  RouterConflict,
  { readonly brand: unique symbol }
>()("RouterConflict", {
  operation: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `the router refused ${this.operation}: ${this.reason}`;
  }
}

/** A call failed for another reason than reachability, the certificate, permissions or a conflict. */
export class RouterRequestFailed extends Schema.TaggedError<
  RouterRequestFailed,
  { readonly brand: unique symbol }
>()("RouterRequestFailed", {
  operation: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `the router: ${this.operation} failed: ${this.reason}`;
  }
}

/** Several objects of the kind have the name an object is found by: which one is meant is unclear. */
export class AmbiguousName extends Schema.TaggedError<
  AmbiguousName,
  { readonly brand: unique symbol }
>()("AmbiguousName", {
  kind: Schema.String,
  wanted: Schema.String,
  ids: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return `${this.ids.length} ${this.kind}s are named ${this.wanted} (${Arr.join(this.ids, ", ")}): set id to the one meant`;
  }
}

/** An object a prop names by its name does not exist on the router. */
export class ReferenceNotFound extends Schema.TaggedError<
  ReferenceNotFound,
  { readonly brand: unique symbol }
>()("ReferenceNotFound", {
  kind: Schema.String,
  wanted: Schema.String,
  /** How `wanted` names it. @default "name" */
  by: Schema.optional(Schema.Literals(["name", "id"])),
}) {
  override get message(): string {
    return `the router has no ${this.kind} ${this.by === "id" ? "with id" : "named"} ${this.wanted}`;
  }
}

/** The router manages no device with the MAC address, or the device has no port with that number. */
export class PortNotFound extends Schema.TaggedError<
  PortNotFound,
  { readonly brand: unique symbol }
>()("PortNotFound", {
  device: Schema.String,
  index: Schema.Int,
}) {
  override get message(): string {
    return `the router has no port ${this.index} on a device ${this.device} (is the device adopted?)`;
  }
}

/** A port the stack doesn't have and didn't take over: only an adopted one is written. */
export class PortNotAdopted extends Schema.TaggedError<
  PortNotAdopted,
  { readonly brand: unique symbol }
>()("PortNotAdopted", {
  device: Schema.String,
  index: Schema.Int,
}) {
  override get message(): string {
    return `port ${this.index} of device ${this.device} was not taken over: deploy it with adopt; a resource on an id a rename gave up is never asked, so give it a new id`;
  }
}

/**
 * The change needs a new object, and the resource does not allow replacement: the old one would be deleted (a
 * network or a zone with everything that uses it). Raised while planning, before anything changes.
 */
export class ReplacementRequired extends Schema.TaggedError<
  ReplacementRequired,
  { readonly brand: unique symbol }
>()("ReplacementRequired", {
  resourceType: Schema.String,
  /** The object: its name, or a client's MAC address. */
  object: Schema.String,
  /** What differs, one line each, e.g. `mac: aa:… -> bb:…`. */
  changes: Schema.Array(Schema.String),
  /** Seen only while deploying, after a plan that didn't show it: planning again does. */
  planAgain: Schema.optional(Schema.Boolean),
  /** What to do when planning again doesn't show it. */
  otherwise: Schema.optional(Schema.String),
}) {
  override get message(): string {
    const next =
      this.planAgain === true
        ? `plan again to see the replacement${this.otherwise === undefined ? "" : `; ${this.otherwise}`}`
        : "set allowReplacement to replace it";
    return `${this.resourceType} ${this.object} would have to be replaced (${Arr.join(this.changes, "; ")}); ${next}`;
  }
}

/**
 * The router has the object a write would change, but the stack never took it over: it appeared after the ownership
 * check, or a replacement would take it over after removing the old object first, which Alchemy can't carry through.
 */
export class NotTakenOver extends Schema.TaggedError<
  NotTakenOver,
  { readonly brand: unique symbol }
>()("NotTakenOver", {
  resourceType: Schema.String,
  /** The object: its name, or a client's MAC address. */
  object: Schema.String,
  /** The router's id of the object found. */
  id: Schema.String,
  /** Found as the target of a replacement that removes the old object first. */
  replacing: Schema.Boolean,
}) {
  override get message(): string {
    return this.replacing
      ? `${this.resourceType} ${this.object}: the router already has it (${this.id}), and a replacement that removes ` +
          "the old one first can't take it over; remove the resource and deploy, then declare it again with adopt(true)"
      : `${this.resourceType} ${this.object}: the router has it (${this.id}) since the ownership check, and it was ` +
          "never taken over; plan again (with adopt(true) to take it over)";
  }
}

/** A prop has a value the router cannot take. Raised while planning, before anything changes. */
export class InvalidUniFiProps extends Schema.TaggedError<
  InvalidUniFiProps,
  { readonly brand: unique symbol }
>()("InvalidUniFiProps", {
  resourceType: Schema.String,
  prop: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `${this.resourceType}: ${this.prop}: ${this.reason}`;
  }
}

/** Every failure a call to the router can end in. */
export type RouterError =
  | RouterUnreachable
  | RouterCertificateRefused
  | RouterForbidden
  | RouterConflict
  | RouterRequestFailed;
