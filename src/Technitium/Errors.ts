// What the Technitium resources fail with: one tag per failure that happens in practice (Alchemy's "Typed Error
// Doctrine"). A node that does not answer, or refuses a read, is never taken for one without a cluster, a zone or a
// record: those are different errors, and nothing plans a creation or deletion from them.
import * as Arr from "effect/Array";
import * as Schema from "effect/Schema";

/** The node's API did not answer: refused, no route, or no answer in time. */
export class NodeUnreachable extends Schema.TaggedError<
  NodeUnreachable,
  { readonly brand: unique symbol }
>()("NodeUnreachable", {
  url: Schema.String,
  operation: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `Technitium at ${this.url} did not answer ${this.operation}: ${this.reason}`;
  }
}

/** The node refused the login or the call: a wrong password, or a user without the permission. */
export class TechnitiumForbidden extends Schema.TaggedError<
  TechnitiumForbidden,
  { readonly brand: unique symbol }
>()("TechnitiumForbidden", {
  url: Schema.String,
  operation: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `Technitium at ${this.url} refused ${this.operation}: ${this.reason}`;
  }
}

/** A call failed for another reason than reachability or permissions. */
export class TechnitiumRequestFailed extends Schema.TaggedError<
  TechnitiumRequestFailed,
  { readonly brand: unique symbol }
>()("TechnitiumRequestFailed", {
  url: Schema.String,
  operation: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `Technitium at ${this.url}: ${this.operation} failed: ${this.reason}`;
  }
}

/** A prop has a value the resource cannot apply. Raised while planning, before anything changes. */
export class InvalidTechnitiumProps extends Schema.TaggedError<
  InvalidTechnitiumProps,
  { readonly brand: unique symbol }
>()("InvalidTechnitiumProps", {
  resourceType: Schema.String,
  prop: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `${this.resourceType}: ${this.prop}: ${this.reason}`;
  }
}

/** Technitium can never change a cluster's domain: a new domain is a new cluster. Raised while planning. */
export class ClusterDomainImmutable extends Schema.TaggedError<
  ClusterDomainImmutable,
  { readonly brand: unique symbol }
>()("ClusterDomainImmutable", {
  current: Schema.String,
  wanted: Schema.String,
}) {
  override get message(): string {
    return `the cluster's domain is ${this.current} and can never change to ${this.wanted}`;
  }
}

/** A declared node is in a cluster of another domain. Nothing here takes it out of that cluster. */
export class NodeInOtherCluster extends Schema.TaggedError<
  NodeInOtherCluster,
  { readonly brand: unique symbol }
>()("NodeInOtherCluster", {
  node: Schema.String,
  domain: Schema.String,
}) {
  override get message(): string {
    return `node ${this.node} is in the cluster of ${this.domain}, another cluster`;
  }
}

/** The server at a node's URL calls itself something else than the node's name. */
export class NodeNameMismatch extends Schema.TaggedError<
  NodeNameMismatch,
  { readonly brand: unique symbol }
>()("NodeNameMismatch", {
  node: Schema.String,
  url: Schema.String,
  reported: Schema.String,
}) {
  override get message(): string {
    return `the server at ${this.url} is ${this.reported}, not node ${this.node}`;
  }
}

/**
 * The cluster's primary does not answer. Never promoted on its own: set `promote` to the node that is to take over
 * when the primary is gone for good.
 */
export class PrimaryUnreachable extends Schema.TaggedError<
  PrimaryUnreachable,
  { readonly brand: unique symbol }
>()("PrimaryUnreachable", {
  primary: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `the cluster's primary ${this.primary} does not answer (${this.reason}); set promote to the node that takes over if it is gone for good`;
  }
}

/** Several nodes call themselves primary, and neither `promote` nor the last deploy says which one is. */
export class SplitBrain extends Schema.TaggedError<SplitBrain, { readonly brand: unique symbol }>()(
  "SplitBrain",
  {
    primaries: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `${Arr.join(this.primaries, " and ")} each call themselves the primary; set promote to the one that is`;
  }
}

/** The node a settings resource writes to is no longer the cluster's primary: plan again. */
export class NotPrimary extends Schema.TaggedError<NotPrimary, { readonly brand: unique symbol }>()(
  "NotPrimary",
  {
    url: Schema.String,
    domain: Schema.String,
  },
) {
  override get message(): string {
    return `the node at ${this.url} is not the primary of the cluster of ${this.domain} any more; plan again`;
  }
}

/** A zone of the name exists with another type: changing a zone's type needs a new zone, and its records. */
export class ZoneTypeConflict extends Schema.TaggedError<
  ZoneTypeConflict,
  { readonly brand: unique symbol }
>()("ZoneTypeConflict", {
  zone: Schema.String,
  current: Schema.String,
  wanted: Schema.String,
}) {
  override get message(): string {
    return `zone ${this.zone} is a ${this.current} zone, not a ${this.wanted} zone`;
  }
}

/**
 * A zone the cluster would make, its domain's or its catalog's, exists on the node that is to start the cluster.
 * Starting the cluster would rewrite it, and removing the cluster delete it: delete or rename it first.
 */
export class ClusterZoneExists extends Schema.TaggedError<
  ClusterZoneExists,
  { readonly brand: unique symbol }
>()("ClusterZoneExists", {
  node: Schema.String,
  zone: Schema.String,
}) {
  override get message(): string {
    return `zone ${this.zone} exists on ${this.node}, which is to start the cluster: delete or rename it first`;
  }
}
