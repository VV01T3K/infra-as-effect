import * as Admin from "@distilled.cloud/technitium/admin";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { type NodeError, type Requirements, session, type Session } from "./Client.ts";
import type { ClusterAttributes } from "./Cluster.ts";
import { NodeUnreachable, NotPrimary, SplitBrain } from "./Errors.ts";

/** The part of a cluster's attributes a settings resource needs. */
export type ClusterRef = Pick<ClusterAttributes, "domain" | "primaryUrl" | "urls">;

/**
 * Last confirmed live primary URL per cluster domain within one `Technitium.providers()` instance.
 * When it differs from a stale `olds.cluster.primaryUrl`, `onPrimary` probes the other members of `cluster.urls`
 * first so replacement deletes after a promotion do not stall on the dead old primary while still catching split brain.
 */
const PrimaryHint = Context.Reference<Ref.Ref<ReadonlyMap<string, string>> | undefined>(
  "infra-as-effect/Technitium/Primary/PrimaryHint",
  { defaultValue: () => undefined },
);

/** One primary hint table per `Technitium.providers()` instance. */
export const PrimaryHintLayer: Layer.Layer<never> = Layer.effect(
  PrimaryHint,
  Ref.make<ReadonlyMap<string, string>>(new Map()),
);

/** Remembers `url` as the last confirmed live primary of `domain` in this provider instance. */
export const recordPrimary = ({
  domain,
  url,
}: {
  readonly domain: string;
  readonly url: string;
}): Effect.Effect<void> =>
  Effect.gen(function* () {
    const ref = yield* PrimaryHint;
    if (ref === undefined) return;
    yield* Ref.update(ref, (map) => {
      if (map.get(domain) === url) return map;
      const next = new Map(map);
      next.set(domain, url);
      return next;
    });
  });

/** Drops any remembered primary for `domain` in this provider instance. */
export const clearPrimary = (domain: string): Effect.Effect<void> =>
  Effect.gen(function* () {
    const ref = yield* PrimaryHint;
    if (ref === undefined) return;
    yield* Ref.update(ref, (map) => {
      if (!map.has(domain)) return map;
      const next = new Map(map);
      next.delete(domain);
      return next;
    });
  });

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
        const ref = yield* PrimaryHint;
        const hinted = ref === undefined ? undefined : (yield* Ref.get(ref)).get(cluster.domain);
        const useHint =
          hinted !== undefined && hinted !== cluster.primaryUrl && cluster.urls.includes(hinted);

        const tryRecorded = session(cluster.primaryUrl).pipe(
          Effect.flatMap((api) =>
            Effect.map(isPrimary(api, cluster.domain), (yes) => (yes ? api : undefined)),
          ),
          Effect.catchTag("NodeUnreachable", Effect.succeed),
        );

        const probeNonRecorded = Effect.filter(
          Arr.filter(cluster.urls, (url) => url !== cluster.primaryUrl),
          (url) =>
            session(url).pipe(
              Effect.flatMap((api) => isPrimary(api, cluster.domain)),
              Effect.scoped,
              Effect.catchTag("NodeUnreachable", () => Effect.succeed(false)),
            ),
          { concurrency: "unbounded" },
        );

        const useClaimant = Effect.fnUntraced(function* (url: string) {
          const api = yield* session(url);
          if (yield* isPrimary(api, cluster.domain)) {
            yield* recordPrimary({ domain: cluster.domain, url });
            const value = yield* use(api);
            return Option.some(value);
          }
          return Option.none<A>();
        });

        if (useHint) {
          const claimants = yield* probeNonRecorded;
          const [only, ...rest] = claimants;
          if (rest.length > 0) {
            yield* clearPrimary(cluster.domain);
            return yield* SplitBrain.make({ primaries: claimants });
          }
          // Only skip `cluster.primaryUrl` when the sole non-recorded claimant matches the hint.
          if (only !== undefined && only === hinted) {
            const result = yield* useClaimant(only);
            if (Option.isSome(result)) return result.value;
          }
          const recorded = yield* tryRecorded;
          if (recorded !== undefined && !Schema.is(NodeUnreachable)(recorded)) {
            if (only !== undefined && only !== hinted) {
              yield* clearPrimary(cluster.domain);
              return yield* SplitBrain.make({ primaries: [cluster.primaryUrl, only] });
            }
            yield* recordPrimary({ domain: cluster.domain, url: cluster.primaryUrl });
            return yield* use(recorded);
          }
          if (only !== undefined && only !== hinted) {
            const result = yield* useClaimant(only);
            if (Option.isSome(result)) return result.value;
          }
          yield* clearPrimary(cluster.domain);
          return yield* recorded === undefined
            ? NotPrimary.make({ url: cluster.primaryUrl, domain: cluster.domain })
            : Effect.fail(recorded);
        }

        const recorded = yield* tryRecorded;
        if (recorded !== undefined && !Schema.is(NodeUnreachable)(recorded)) {
          yield* recordPrimary({ domain: cluster.domain, url: cluster.primaryUrl });
          return yield* use(recorded);
        }
        const claimants = yield* probeNonRecorded;
        const [only, ...rest] = claimants;
        if (rest.length > 0) {
          yield* clearPrimary(cluster.domain);
          return yield* SplitBrain.make({ primaries: claimants });
        }
        if (only !== undefined) {
          const result = yield* useClaimant(only);
          if (Option.isSome(result)) return result.value;
        }
        yield* clearPrimary(cluster.domain);
        return yield* recorded === undefined
          ? NotPrimary.make({ url: cluster.primaryUrl, domain: cluster.domain })
          : Effect.fail(recorded);
      }),
    ),
);
