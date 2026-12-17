import * as Admin from "@distilled.cloud/technitium/admin";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { type NodeError, type Requirements, session, type Session } from "./Client.ts";
import type { ClusterAttributes } from "./Cluster.ts";
import { NodeUnreachable, NotPrimary, SplitBrain } from "./Errors.ts";

/** The part of a cluster's attributes a settings resource needs. */
export type ClusterRef = Pick<ClusterAttributes, "domain" | "primaryUrl" | "urls">;

/**
 * Whether the plan knows the cluster's primary. It does not when the cluster changes in the same deploy: Alchemy then
 * shows a settings resource only the cluster's stable attributes (its domain), and the primary is read when it applies.
 */
export const primaryKnown = (cluster: Partial<ClusterRef>): cluster is ClusterRef =>
  cluster.primaryUrl !== undefined && cluster.urls !== undefined;

/** Whether the node behind `api` is the primary of the cluster of `domain`. */
const isPrimary = (api: Session, domain: string) =>
  api
    .call("reading the cluster state", Admin.getClusterState({}))
    .pipe(
      Effect.map(
        (state) =>
          state.clusterInitialized === true &&
          state.clusterDomain === domain &&
          Arr.some(
            state.clusterNodes ?? [],
            (node) => node.state === "Self" && node.type === "Primary",
          ),
      ),
    );

/**
 * Runs `use` with a session on the cluster's primary: the last deployed one, or after a promotion the one other node
 * that calls itself primary. A write anywhere else would be overwritten by the next sync.
 */
export const onPrimary: {
  <A, E, R>(
    use: (api: Session) => Effect.Effect<A, E, R>,
  ): (
    cluster: ClusterRef,
  ) => Effect.Effect<
    A,
    E | NotPrimary | SplitBrain | NodeError,
    Exclude<R, Scope.Scope> | Requirements
  >;
  <A, E, R>(
    cluster: ClusterRef,
    use: (api: Session) => Effect.Effect<A, E, R>,
  ): Effect.Effect<
    A,
    E | NotPrimary | SplitBrain | NodeError,
    Exclude<R, Scope.Scope> | Requirements
  >;
} = Function.dual(
  2,
  <A, E, R>(cluster: ClusterRef, use: (api: Session) => Effect.Effect<A, E, R>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const recorded = yield* session(cluster.primaryUrl).pipe(
          Effect.flatMap((api) =>
            Effect.map(isPrimary(api, cluster.domain), (yes) => (yes ? api : undefined)),
          ),
          Effect.catchTag("NodeUnreachable", Effect.succeed),
        );
        if (recorded !== undefined && !Schema.is(NodeUnreachable)(recorded)) {
          return yield* use(recorded);
        }
        // Asking the others: one that does not answer is not the primary for this question only.
        const claimants = yield* Effect.filter(
          Arr.filter(cluster.urls, (url) => url !== cluster.primaryUrl),
          (url) =>
            session(url).pipe(
              Effect.flatMap((api) => isPrimary(api, cluster.domain)),
              Effect.scoped,
              Effect.catchTag("NodeUnreachable", () => Effect.succeed(false)),
            ),
          { concurrency: "unbounded" },
        );
        const [only, ...rest] = claimants;
        if (rest.length > 0) return yield* SplitBrain.make({ primaries: claimants });
        if (only !== undefined) {
          const api = yield* session(only);
          if (yield* isPrimary(api, cluster.domain)) return yield* use(api);
        }
        return yield* recorded === undefined
          ? NotPrimary.make({ url: cluster.primaryUrl, domain: cluster.domain })
          : Effect.fail(recorded);
      }),
    ),
);
