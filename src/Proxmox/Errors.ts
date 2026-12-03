// What the Proxmox resources fail with: one tag per failure that happens in practice (Alchemy's "Typed Error
// Doctrine"). Forbidden and not-found are never the same thing: a guest the token may not read is not gone
// (infra-as-script lost every LXC guest to that mistake, 2026-10-06).
import * as Arr from "effect/Array";
import * as Schema from "effect/Schema";

/**
 * The token may not do this here. Raised for every refused call, reads included: a guest the token may not read
 * is not gone, so nothing plans its creation or deletion.
 */
export class ProxmoxForbidden extends Schema.TaggedError<
  ProxmoxForbidden,
  { readonly brand: unique symbol }
>()("ProxmoxForbidden", {
  node: Schema.String,
  operation: Schema.String,
  /** What Proxmox VE answered, e.g. `Permission check failed (/vms/200, VM.Audit)`. */
  reason: Schema.String,
}) {
  override get message(): string {
    return `Proxmox VE on ${this.node} refused ${this.operation}: ${this.reason}`;
  }
}

/** A call to Proxmox VE failed for another reason than permissions, or a task it started failed. */
export class ProxmoxRequestFailed extends Schema.TaggedError<
  ProxmoxRequestFailed,
  { readonly brand: unique symbol }
>()("ProxmoxRequestFailed", {
  node: Schema.String,
  operation: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `Proxmox VE on ${this.node}: ${this.operation} failed: ${this.reason}`;
  }
}

/** The token lacks privileges every change of a guest needs, found before anything is read or changed. */
export class InsufficientPrivileges extends Schema.TaggedError<
  InsufficientPrivileges,
  { readonly brand: unique symbol }
>()("InsufficientPrivileges", {
  /** Each missing privilege, as `<path> <privilege>`. */
  missing: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return `the Proxmox VE token lacks ${Arr.join(this.missing, ", ")}`;
  }
}

/**
 * The change needs a new guest (and with it the loss of the old one's disks), and the resource does not allow
 * replacement. Raised while planning, before anything changes.
 */
export class ReplacementRequired extends Schema.TaggedError<
  ReplacementRequired,
  { readonly brand: unique symbol }
>()("ReplacementRequired", {
  node: Schema.String,
  vmid: Schema.Int,
  /** What differs, one line each, e.g. `unprivileged: 1 -> 0`. */
  changes: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return `guest ${this.vmid} on ${this.node} would have to be replaced (${Arr.join(this.changes, "; ")}); set allowReplacement to replace it`;
  }
}

/** A prop has a value the guest cannot have. Raised while planning, before anything changes. */
export class InvalidLxcProps extends Schema.TaggedError<
  InvalidLxcProps,
  { readonly brand: unique symbol }
>()("InvalidLxcProps", {
  vmid: Schema.Int,
  prop: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `guest ${this.vmid}: ${this.prop}: ${this.reason}`;
  }
}

/** The guest still has changes waiting for a restart after it restarted. */
export class RestartIncomplete extends Schema.TaggedError<
  RestartIncomplete,
  { readonly brand: unique symbol }
>()("RestartIncomplete", {
  node: Schema.String,
  vmid: Schema.Int,
  pending: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return `guest ${this.vmid} on ${this.node} restarted, and still waits to apply ${Arr.join(this.pending, ", ")}`;
  }
}
