// Technitium.Cluster: the DNS servers as one cluster (docs/plan.md, "Target architecture", DNS). Role-agnostic: no
// node is the primary by declaration. Each deploy reads every node, finds the current primary, and brings the others
// in as its secondaries; a node that was rebuilt, or left behind by a promotion, joins again by itself (joining
// replaces its settings with the primary's, so no volume is ever wiped). A lost primary is replaced only on request:
// `promote`.
import * as Technitium from "@distilled.cloud/technitium";
import * as Admin from "@distilled.cloud/technitium/admin";
import * as Zones from "@distilled.cloud/technitium/zones";
import { OwnedBySomeoneElse, Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Str from "effect/String";
import { Login, type NodeError, type Requirements, session, type Session } from "./Client.ts";
import {
  ClusterDomainImmutable,
  ClusterZoneExists,
  InvalidTechnitiumProps,
  NodeInOtherCluster,
  NodeNameMismatch,
  type NodeUnreachable,
  PrimaryUnreachable,
  SplitBrain,
  TechnitiumRequestFailed,
} from "./Errors.ts";
import type { Providers } from "./Providers.ts";

export interface ClusterNode {
  /** The node's name. In the cluster its server domain is `<name>.<domain>`; the server must already call itself that, or `<name>`. */
  name: string;
  /**
   * Origin of its web service as this computer reaches it, such as `https://10.20.0.10:53443`: HTTPS, or HTTP on a
   * loopback address only (the session token travels in a header). The stack's HTTP client decides which
   * certificates it trusts.
   */
  url: string;
  /** The address the other nodes reach it at. */
  address: string;
}

export interface ClusterProps {
  /**
   * The cluster's domain; the zone of the nodes' own names. Technitium can never change it: a different domain fails
   * the plan.
   */
  domain: string;
  /** The servers, in any order: which one is primary is found, not declared. The first one starts a new cluster. */
  nodes: ClusterNode[];
  /**
   * The node to make primary. Set it when the primary is gone for good: the deploy then makes this node primary
   * (if the old primary still answers, it hands over and joins again as a secondary). Without it, a primary that
   * does not answer fails the deploy; it is never replaced on its own. Keeping it set keeps that node primary.
   */
  promote?: string;
}

export interface ClusterAttributes {
  domain: string;
  /** The primary's name. */
  primary: string;
  /** The primary's web service origin, where settings are written. */
  primaryUrl: string;
  /** The names of the nodes in the cluster. */
  nodes: string[];
  /**
   * Every node's web service origin: where a settings resource looks for the primary when the one its old props name
   * was replaced since.
   */
  urls: string[];
}

/**
 * A Technitium DNS cluster across `nodes`. Each deploy reads every node's cluster state:
 *
 * - No node in a cluster, and every node answering: the first node (or `promote`) starts the cluster.
 * - Otherwise the current primary is the node that calls itself primary. When several do (an old primary came back
 *   after a promotion), `promote` or the primary of the last deploy decides; else the plan fails with `SplitBrain`.
 * - Every other node becomes the primary's secondary: one in no cluster joins; one left behind by a promotion, or
 *   in the cluster but not known to the primary, leaves its old cluster first. Before joining, it deletes its own
 *   copies of the zones the cluster serves, which the join brings back from the primary.
 * - A node the primary lists that is not declared is removed from the cluster.
 *
 * A new cluster starts only on a node without zones of the cluster's domain or catalog (`ClusterZoneExists`): starting
 * it would take them over, and removing it delete them.
 *
 * A node that does not answer is never taken for one in no cluster: the deploy waits for it (it may be starting), and
 * fails with `NodeUnreachable` when it does not come. Changing `domain` fails the plan (`ClusterDomainImmutable`).
 *
 * A cluster that exists before the first deploy is taken over only with `adopt(true)` or `--adopt`. Removing the
 * resource takes the secondaries out, ends the cluster on the primary and deletes the cluster's domain zone; the
 * servers keep running, the primary with its other zones.
 *
 * @example
 * ```typescript
 * const dns = yield* Technitium.Cluster("dns", {
 *   domain: "lab.example.com",
 *   nodes: [
 *     { name: "ns1", url: "https://10.0.0.53:53443", address: "10.0.0.53" },
 *     { name: "ns2", url: "https://10.0.1.53:53443", address: "10.0.1.53" },
 *   ],
 * });
 * ```
 */
export interface Cluster extends Resource<
  "Technitium.Cluster",
  ClusterProps,
  ClusterAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const Cluster = Resource<Cluster>("Technitium.Cluster");

const resourceType = "Technitium.Cluster";

export interface ClusterOptions {
  /** How long a deploy waits for a node that does not answer before it gives up on it. */
  readonly readyTimeout: Duration.Duration;
}

/** The cluster provider's settings, read when it is built. Tests shorten the wait; deploys keep the default. */
export const ClusterOptions = Context.Reference<ClusterOptions>(
  "infra-as-effect/Technitium/Cluster/ClusterOptions",
  { defaultValue: () => ({ readyTimeout: Duration.minutes(2) }) },
);

/** How often a deploy asks a node that does not answer again. */
const readyPollMillis = 2_000;
/** How long joining, promoting and leaving may take: the node talks to the primary meanwhile. */
const clusterCallTimeout = "2 minutes";

/** The zone that lists the cluster's zones; Technitium names it after the domain. */
export const catalogOf = (domain: string) => `cluster-catalog.${domain}`;

const fqdnOf = (props: Pick<ClusterProps, "domain">, name: string) => `${name}.${props.domain}`;

const invalid = (prop: string, reason: string) =>
  InvalidTechnitiumProps.make({ resourceType, prop, reason });

const validate = Effect.fnUntraced(function* (props: ClusterProps) {
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(props.domain)) {
    return yield* invalid("domain", `${props.domain} is not a domain name in lower case`);
  }
  if (props.nodes.length === 0) return yield* invalid("nodes", "a cluster needs a node");
  const names = Arr.map(props.nodes, (node) => node.name);
  if (Arr.dedupe(names).length !== names.length) {
    return yield* invalid("nodes", "two nodes have the same name");
  }
  for (const node of props.nodes) {
    if (!/^[a-z0-9-]+$/i.test(node.name)) {
      return yield* invalid("nodes", `${node.name} is not a host name label`);
    }
    yield* Technitium.normalizeApiUrl(node.url).pipe(
      Effect.mapError((error) => invalid("nodes", `${node.name}: ${error.message}`)),
    );
  }
  if (props.promote !== undefined && !names.includes(props.promote)) {
    return yield* invalid("promote", `${props.promote} is not one of the nodes`);
  }
  return props;
});

/** A node of a cluster, as a member's cluster state lists it. */
interface Listed {
  readonly id: number | undefined;
  readonly name: string;
  readonly type: string;
  readonly url: string | undefined;
  readonly self: boolean;
}

/** What one declared node said about itself. */
type Observation =
  | { readonly kind: "unreachable"; readonly node: ClusterNode; readonly error: NodeUnreachable }
  | { readonly kind: "free"; readonly node: ClusterNode }
  | {
      readonly kind: "member";
      readonly node: ClusterNode;
      readonly domain: string;
      readonly primary: boolean;
      /** Its own URL in the cluster, as the others reach it. */
      readonly clusterUrl: string;
      readonly listed: ReadonlyArray<Listed>;
    };

type Member = Extract<Observation, { readonly kind: "member" }>;

const listedOf = (state: Admin.GetClusterStateResponse): ReadonlyArray<Listed> =>
  Arr.filterMap(state.clusterNodes ?? [], (item) =>
    item.name === undefined || item.type === undefined
      ? Result.failVoid
      : Result.succeed({
          id: item.id,
          name: item.name,
          type: item.type,
          url: item.url,
          self: item.state === "Self",
        }),
  );

/** Reads one node's cluster state. Only a node that does not answer is `unreachable`; a refusal fails. */
const observeNode = (node: ClusterNode) =>
  Effect.scoped(
    Effect.gen(function* () {
      const api = yield* session(node.url);
      const state = yield* api.call("reading the cluster state", Admin.getClusterState({}));
      const reported = state.dnsServerDomain ?? "";
      if (state.clusterInitialized !== true || state.clusterDomain === undefined) {
        if (reported !== node.name && !Str.startsWith(`${node.name}.`)(reported)) {
          return yield* NodeNameMismatch.make({ node: node.name, url: node.url, reported });
        }
        const free: Observation = { kind: "free", node };
        return free;
      }
      if (reported !== `${node.name}.${state.clusterDomain}`) {
        return yield* NodeNameMismatch.make({ node: node.name, url: node.url, reported });
      }
      const listed = listedOf(state);
      const self = Arr.findFirst(listed, (item) => item.self);
      const member: Observation = {
        kind: "member",
        node,
        domain: state.clusterDomain,
        primary: Option.exists(self, (item) => item.type === "Primary"),
        clusterUrl: Option.match(self, {
          onNone: () => "",
          onSome: (item) => item.url ?? "",
        }),
        listed,
      };
      return member;
    }),
  ).pipe(
    Effect.catchTag("NodeUnreachable", (error) =>
      Effect.succeed<Observation>({ kind: "unreachable", node, error }),
    ),
  );

const observeAll = (props: ClusterProps) =>
  Effect.forEach(props.nodes, observeNode, { concurrency: "unbounded" });

/** Who the primary is: a node that answers, or the name of one that does not. */
interface Primary {
  readonly name: string;
  readonly member: Member | undefined;
}

interface Assessment {
  readonly observations: ReadonlyArray<Observation>;
  readonly members: ReadonlyArray<Member>;
  /** `undefined`: no node that answers is in the cluster. */
  readonly primary: Primary | undefined;
  readonly unreachable: ReadonlyArray<Extract<Observation, { readonly kind: "unreachable" }>>;
}

/**
 * Finds the current primary in what the nodes said. `last` is the primary of the last deploy: when several nodes
 * call themselves primary, it (or `promote`) says which one is; when it does not answer and another node calls
 * itself primary, that other node is an old primary that came back, and the primary is still `last`.
 */
const assess = Effect.fnUntraced(function* (
  props: ClusterProps,
  observations: ReadonlyArray<Observation>,
  last: string | undefined,
) {
  const nameOf = (fqdn: string) =>
    Option.getOrElse(
      Arr.findFirst(props.nodes, (node) => fqdnOf(props, node.name) === fqdn),
      () => ({ name: fqdn }),
    ).name;
  const initialized = Arr.filter(
    observations,
    (observation): observation is Member => observation.kind === "member",
  );
  const members = Arr.filter(initialized, (member) => member.domain === props.domain);
  const foreign = Arr.filter(initialized, (member) => member.domain !== props.domain);
  const first = Arr.head(foreign);
  if (Option.isSome(first)) {
    return yield* members.length === 0
      ? ClusterDomainImmutable.make({ current: first.value.domain, wanted: props.domain })
      : NodeInOtherCluster.make({ node: first.value.node.name, domain: first.value.domain });
  }
  const unreachable = Arr.filter(
    observations,
    (observation): observation is Extract<Observation, { readonly kind: "unreachable" }> =>
      observation.kind === "unreachable",
  );
  const unreachableNamed = (name: string) =>
    Arr.some(unreachable, (observation) => observation.node.name === name);
  const memberNamed = (name: string) =>
    Arr.findFirst(members, (member) => member.node.name === name);
  const answering = (name: string): Primary => ({
    name,
    member: Option.getOrUndefined(memberNamed(name)),
  });

  const claimants = Arr.filter(members, (member) => member.primary);
  const claimantNames = Arr.map(claimants, (member) => member.node.name);
  let primary: Primary | undefined;
  if (claimants.length > 1) {
    const chosen = Arr.findFirst(
      [props.promote, last],
      (name) => name !== undefined && claimantNames.includes(name),
    );
    if (Option.isNone(chosen) || chosen.value === undefined) {
      return yield* SplitBrain.make({ primaries: claimantNames });
    }
    primary = answering(chosen.value);
  } else if (claimants.length === 1) {
    const [claimant] = claimantNames;
    primary =
      last !== undefined && last !== claimant && unreachableNamed(last)
        ? { name: last, member: undefined }
        : answering(claimant ?? "");
  } else if (members.length > 0) {
    // Only secondaries answer: their primary is the one they list.
    const named = Arr.dedupe(
      Arr.flatMap(members, (member) =>
        Arr.filterMap(member.listed, (item) =>
          item.type === "Primary" ? Result.succeed(nameOf(item.name)) : Result.failVoid,
        ),
      ),
    );
    const [only] = named;
    if (named.length === 1 && only !== undefined) primary = { name: only, member: undefined };
    else if (last !== undefined && named.includes(last))
      primary = { name: last, member: undefined };
    else return yield* SplitBrain.make({ primaries: named });
  }
  const assessment: Assessment = { observations, members, primary, unreachable };
  return assessment;
});

/** Whether `observation` is a secondary that the primary lists, and that lists the primary as its own. */
const isGoodSecondary = (props: ClusterProps, primary: Member, observation: Observation) => {
  if (observation.kind !== "member" || observation.primary) return false;
  const own = fqdnOf(props, observation.node.name);
  const primaryName = fqdnOf(props, primary.node.name);
  return (
    Arr.some(primary.listed, (item) => item.name === own && item.type === "Secondary") &&
    Arr.some(observation.listed, (item) => item.name === primaryName && item.type === "Primary")
  );
};

/** Nodes the primary lists that are not declared: removed from the cluster. */
const strangers = (props: ClusterProps, primary: Member) => {
  const declared = new Set(Arr.map(props.nodes, (node) => fqdnOf(props, node.name)));
  return Arr.filter(
    primary.listed,
    (item) => !item.self && item.type === "Secondary" && !declared.has(item.name),
  );
};

const attributesOf = (props: ClusterProps, primary: ClusterNode): ClusterAttributes => ({
  domain: props.domain,
  primary: primary.name,
  primaryUrl: primary.url,
  nodes: Arr.map(props.nodes, (node) => node.name),
  urls: Arr.map(props.nodes, (node) => node.url),
});

const nodeNamed = (props: ClusterProps, name: string) =>
  Option.getOrUndefined(Arr.findFirst(props.nodes, (node) => node.name === name));

const sameList = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && Arr.every(a, (item, index) => item === b[index]);

/** Whether the cluster matches the props: a primary that answers, every other node its secondary, no stranger. */
const converged = (props: ClusterProps, assessment: Assessment, output?: ClusterAttributes) => {
  const primary = assessment.primary?.member;
  if (primary === undefined || assessment.unreachable.length > 0) return false;
  if (props.promote !== undefined && props.promote !== primary.node.name) return false;
  const wanted = attributesOf(props, primary.node);
  if (
    output?.primary !== wanted.primary ||
    output.primaryUrl !== wanted.primaryUrl ||
    !sameList(output.nodes, wanted.nodes) ||
    !sameList(output.urls, wanted.urls)
  ) {
    return false;
  }
  if (strangers(props, primary).length > 0) return false;
  return Arr.every(
    assessment.observations,
    (observation) =>
      observation.node.name === primary.node.name || isGoodSecondary(props, primary, observation),
  );
};

/** Runs `use` with a session on `node`, closed afterwards. */
const withSession = <A, E, R>(node: ClusterNode, use: (api: Session) => Effect.Effect<A, E, R>) =>
  Effect.scoped(Effect.flatMap(session(node.url), use));

export const ClusterProvider = Provider.effect(
  Cluster,
  Effect.gen(function* () {
    // Calls run with the Login and HTTP client the stack provides when it builds the providers.
    const context = yield* Effect.context<Requirements>();
    const readyTimeoutMillis = Duration.toMillis((yield* ClusterOptions).readyTimeout);

    /**
     * Observes the nodes until every one answers, or until only the primary does not and `promote` names another
     * node (then waiting is what `promote` says not to do), or until the wait is over.
     */
    const observeWhenReady = Effect.fnUntraced(function* (
      props: ClusterProps,
      last: string | undefined,
    ) {
      const deadline = (yield* Clock.currentTimeMillis) + readyTimeoutMillis;
      const attempt: Effect.Effect<
        Assessment,
        Effect.Error<ReturnType<typeof assess>> | NodeError | NodeNameMismatch,
        Login | HttpClient.HttpClient
      > = Effect.gen(function* () {
        const assessment = yield* observeAll(props).pipe(
          Effect.flatMap((observations) => assess(props, observations, last)),
        );
        // With `promote` set, the nodes being recovered are not waited for: only the one to promote.
        const waitingFor = Arr.filter(
          assessment.unreachable,
          (observation) => props.promote === undefined || props.promote === observation.node.name,
        );
        if (waitingFor.length === 0 || (yield* Clock.currentTimeMillis) >= deadline) {
          return assessment;
        }
        yield* Effect.logInfo(
          `waiting for ${Arr.join(
            Arr.map(waitingFor, (observation) => observation.node.name),
            ", ",
          )} to answer`,
        );
        yield* Effect.sleep(readyPollMillis);
        return yield* attempt;
      });
      return yield* attempt;
    });

    /** The zones the primary's cluster serves: the domain's zone, the catalog, and every zone the catalog lists. */
    const clusterZones = Effect.fnUntraced(function* (props: ClusterProps, primary: Session) {
      const listed = yield* primary.call("listing the zones", Zones.listZones({}));
      const catalog = catalogOf(props.domain);
      return Arr.filterMap(listed.zones ?? [], (zone) => {
        // The member's catalog is in the answer but not in the client's type.
        const member = Predicate.hasProperty(zone, "catalog") && zone.catalog === catalog;
        return zone.name !== undefined &&
          (member || zone.name === catalog || zone.name === props.domain)
          ? Result.succeed(zone.name)
          : Result.failVoid;
      });
    });

    /**
     * Makes `node` the secondary of `primary`. Its own copies of the cluster's zones go first: the join refuses a
     * zone that exists, and brings each back from the primary.
     */
    const join = Effect.fnUntraced(function* (
      props: ClusterProps,
      primary: Member,
      node: ClusterNode,
    ) {
      const served = yield* withSession(primary.node, (api) =>
        Effect.gen(function* () {
          // The primary still lists the node as it was before it was rebuilt or left: the join refuses a second
          // node of the name. The node itself is in no cluster now, so nothing asks it to leave.
          const state = yield* api.call("reading the cluster state", Admin.getClusterState({}));
          const own = fqdnOf(props, node.name);
          for (const item of listedOf(state)) {
            if (item.self || item.name !== own || item.id === undefined) continue;
            const id = item.id;
            yield* api.call(
              `deleting the stale entry of ${node.name}`,
              Admin.deleteSecondaryNode({ secondaryNodeId: id }),
              { timeout: clusterCallTimeout },
            );
          }
          return yield* clusterZones(props, api);
        }),
      );
      yield* withSession(node, (api) =>
        Effect.gen(function* () {
          const own = yield* api.call("listing the zones", Zones.listZones({}));
          const stale = Arr.filter(
            Arr.filterMap(own.zones ?? [], (zone) =>
              zone.name === undefined ? Result.failVoid : Result.succeed(zone.name),
            ),
            (name) => served.includes(name),
          );
          for (const zone of stale) {
            yield* api.call(`deleting its copy of zone ${zone}`, Zones.deleteZone({ zone }));
          }
        }),
      );
      yield* Effect.logInfo(`${node.name} joins the cluster of ${primary.node.name}`);
      yield* withSession(node, (api) =>
        Effect.gen(function* () {
          const credentials = yield* Login;
          yield* api.call(
            `joining the cluster of ${primary.node.name}`,
            Admin.initializeAndJoinCluster({
              secondaryNodeIpAddresses: node.address,
              primaryNodeUrl: primary.clusterUrl,
              primaryNodeIpAddress: primary.node.address,
              // Each node serves its own self-signed certificate to the others, as Technitium makes it.
              ignoreCertificateErrors: true,
              primaryNodeUsername: credentials.username,
              primaryNodePassword: credentials.password,
            }),
            { timeout: clusterCallTimeout },
          );
        }),
      );
    });

    /**
     * Deletes the domain's zone, which ending the cluster keeps on the primary. Starting the cluster made it: a cluster
     * never starts over an existing one (`ClusterZoneExists`).
     */
    const deleteDomainZone = Effect.fnUntraced(function* (props: ClusterProps, api: Session) {
      const zones = yield* api.call("listing the zones", Zones.listZones({}));
      if (Arr.some(zones.zones ?? [], (zone) => zone.name === props.domain)) {
        yield* api.call(`deleting zone ${props.domain}`, Zones.deleteZone({ zone: props.domain }));
      }
    });

    return Cluster.Provider.of({
      list: () => Effect.succeed([]),
      stables: ["domain"],

      read: Effect.fn(function* ({ olds, output }) {
        const props = yield* validate(olds);
        const assessment = yield* observeAll(props).pipe(
          Effect.flatMap((observations) => assess(props, observations, output?.primary)),
        );
        if (assessment.primary === undefined) {
          // Gone only when every node answers that it is in no cluster.
          const missing = Arr.head(assessment.unreachable);
          if (Option.isSome(missing)) return yield* missing.value.error;
          return undefined;
        }
        const node = nodeNamed(props, assessment.primary.name);
        if (node === undefined) {
          return yield* PrimaryUnreachable.make({
            primary: assessment.primary.name,
            reason: "the nodes list it as their primary, but it is not one of the nodes",
          });
        }
        const attributes = attributesOf(props, node);
        return output === undefined ? Unowned(attributes) : attributes;
      }, Effect.provideContext(context)),

      diff: Effect.fn(function* ({ news, output }) {
        // Known before the nodes are: the domain never changes.
        const domain = Predicate.hasProperty(news, "domain") ? news.domain : undefined;
        if (output !== undefined && typeof domain === "string" && domain !== output.domain) {
          return yield* ClusterDomainImmutable.make({ current: output.domain, wanted: domain });
        }
        if (!isResolved(news)) return undefined;
        const props = yield* validate(news);
        const assessment = yield* observeAll(props).pipe(
          Effect.flatMap((observations) => assess(props, observations, output?.primary)),
        );
        return converged(props, assessment, output)
          ? ({ action: "noop" } as const)
          : { action: "update" as const, stables: ["domain"] };
      }, Effect.provideContext(context)),

      reconcile: Effect.fn(function* ({ news, olds, output, session: progress }) {
        const props = yield* validate(news);
        if (output !== undefined && props.domain !== output.domain) {
          return yield* ClusterDomainImmutable.make({
            current: output.domain,
            wanted: props.domain,
          });
        }
        let assessment = yield* observeWhenReady(props, output?.primary);

        // Ensure: a cluster, with a primary that answers.
        if (assessment.primary === undefined) {
          const missing = Arr.head(assessment.unreachable);
          // A node that does not answer may be in a cluster already: never start a second one beside it.
          if (Option.isSome(missing)) return yield* missing.value.error;
          const first = props.promote ?? props.nodes[0]?.name ?? "";
          const node = nodeNamed(props, first);
          if (node === undefined) return yield* invalid("nodes", "a cluster needs a node");
          yield* progress.note(`starting the cluster of ${props.domain} on ${node.name}`);
          yield* withSession(node, (api) =>
            Effect.gen(function* () {
              // Starting the cluster takes over these zones, and removing it deletes them: only new ones.
              const zones = yield* api.call("listing the zones", Zones.listZones({}));
              const existing = Arr.findFirst(
                zones.zones ?? [],
                (zone) => zone.name === props.domain || zone.name === catalogOf(props.domain),
              );
              yield* Option.match(existing, {
                onNone: () => Effect.void,
                onSome: (zone) =>
                  Effect.fail(ClusterZoneExists.make({ node: node.name, zone: zone.name ?? "" })),
              });
              yield* api.call(
                "starting the cluster",
                Admin.initializeCluster({
                  clusterDomain: props.domain,
                  primaryNodeIpAddresses: node.address,
                }),
              );
            }),
          );
          assessment = yield* observeAll(props).pipe(
            Effect.flatMap((observations) => assess(props, observations, node.name)),
          );
        } else if (olds === undefined && output === undefined) {
          // A cluster appeared after the plan, which saw none and so did not offer to adopt it.
          return yield* new OwnedBySomeoneElse({
            message: `the nodes are in a cluster of ${props.domain} that this resource did not start. Plan again, and adopt it.`,
            resourceType,
            logicalId: props.domain,
            physicalName: props.domain,
          });
        }

        const current = assessment.primary;
        if (current === undefined) {
          return yield* TechnitiumRequestFailed.make({
            url: props.nodes[0]?.url ?? "",
            operation: "starting the cluster",
            reason: "no node is in the cluster after it started",
          });
        }
        if (props.promote !== undefined && props.promote !== current.name) {
          const target = Arr.findFirst(
            assessment.observations,
            (observation) => observation.node.name === props.promote,
          );
          if (Option.isNone(target)) return yield* invalid("promote", "not one of the nodes");
          if (target.value.kind === "unreachable") return yield* target.value.error;
          // A node to promote has to be a secondary first.
          if (
            current.member !== undefined &&
            !isGoodSecondary(props, current.member, target.value)
          ) {
            yield* join(props, current.member, target.value.node);
          } else if (current.member === undefined && target.value.kind !== "member") {
            return yield* PrimaryUnreachable.make({
              primary: current.name,
              reason: `${target.value.node.name}, to be promoted, is not in the cluster`,
            });
          }
          const forced = current.member === undefined;
          yield* progress.note(
            forced
              ? `promoting ${target.value.node.name}: the primary ${current.name} does not answer and is removed from the cluster`
              : `promoting ${target.value.node.name}; ${current.name} hands over`,
          );
          yield* withSession(target.value.node, (api) =>
            api.call(
              "promoting itself to primary",
              Admin.promoteToPrimary({ forceDeletePrimary: forced }),
              { timeout: clusterCallTimeout },
            ),
          );
          assessment = yield* observeAll(props).pipe(
            Effect.flatMap((observations) => assess(props, observations, target.value.node.name)),
          );
        } else if (current.member === undefined) {
          const reason = Arr.findFirst(
            assessment.unreachable,
            (observation) => observation.node.name === current.name,
          );
          return yield* PrimaryUnreachable.make({
            primary: current.name,
            reason: Option.match(reason, {
              onNone: () => "it is not one of the nodes",
              onSome: (observation) => observation.error.reason,
            }),
          });
        }

        const primary = assessment.primary?.member;
        if (primary === undefined) {
          return yield* PrimaryUnreachable.make({
            primary: assessment.primary?.name ?? props.promote ?? "",
            reason: "it does not answer after the promotion",
          });
        }

        // Sync: every other node the primary's secondary.
        const failures: Array<NodeError> = [];
        for (const observation of assessment.observations) {
          if (observation.node.name === primary.node.name) continue;
          if (isGoodSecondary(props, primary, observation)) continue;
          if (observation.kind === "unreachable") {
            // With `promote` set, a node being recovered joins when it answers again, on a later deploy; meanwhile
            // the settings reach the new primary.
            if (props.promote === undefined) failures.push(observation.error);
            else
              yield* progress.note(
                `${observation.node.name} does not answer; it joins when it does`,
              );
            continue;
          }
          if (observation.kind === "member") {
            yield* progress.note(
              `${observation.node.name} leaves the cluster it was left in by a promotion`,
            );
            yield* withSession(observation.node, (api) =>
              observation.primary
                ? api.call("ending its old cluster", Admin.deleteCluster({ forceDelete: true }), {
                    timeout: clusterCallTimeout,
                  })
                : api.call("leaving its old cluster", Admin.leaveCluster({ forceLeave: true }), {
                    timeout: clusterCallTimeout,
                  }),
            );
          }
          yield* progress.note(
            `${observation.node.name} joins as a secondary of ${primary.node.name}`,
          );
          yield* join(props, primary, observation.node);
        }
        for (const stranger of strangers(props, primary)) {
          if (stranger.id === undefined) continue;
          const id = stranger.id;
          yield* progress.note(`removing ${stranger.name}, not one of the nodes, from the cluster`);
          yield* withSession(primary.node, (api) =>
            api.call(
              `removing ${stranger.name}`,
              Admin.removeSecondaryNode({ secondaryNodeId: id }),
              { timeout: clusterCallTimeout },
            ),
          );
        }
        const failed = Arr.head(failures);
        if (Option.isSome(failed)) return yield* failed.value;
        return attributesOf(props, primary.node);
      }, Effect.provideContext(context)),

      delete: Effect.fn(function* ({ olds, output, session: progress }) {
        const props = olds;
        const assessment = yield* observeAll(props).pipe(
          Effect.flatMap((observations) => assess(props, observations, output.primary)),
        );
        if (assessment.primary === undefined) {
          // Gone only when every node answers that it is in no cluster.
          const missing = Arr.head(assessment.unreachable);
          return yield* Option.match(missing, {
            onNone: () => Effect.void,
            onSome: (observation) => Effect.fail(observation.error),
          });
        }
        const primary = assessment.primary.member;
        if (primary === undefined) {
          return yield* PrimaryUnreachable.make({
            primary: assessment.primary.name,
            reason: "the cluster can only be ended on its primary",
          });
        }
        for (const observation of assessment.observations) {
          if (!isGoodSecondary(props, primary, observation)) continue;
          yield* progress.note(`${observation.node.name} leaves the cluster`);
          yield* withSession(observation.node, (api) =>
            api.call("leaving the cluster", Admin.leaveCluster({}), {
              timeout: clusterCallTimeout,
            }),
          );
        }
        return yield* withSession(primary.node, (api) =>
          Effect.gen(function* () {
            const state = yield* api.call("reading the cluster state", Admin.getClusterState({}));
            for (const item of listedOf(state)) {
              if (item.self || item.id === undefined) continue;
              const id = item.id;
              yield* api.call(
                `removing ${item.name}`,
                Admin.removeSecondaryNode({ secondaryNodeId: id }),
                { timeout: clusterCallTimeout },
              );
            }
            yield* progress.note(`ending the cluster on ${primary.node.name}`);
            yield* api.call("ending the cluster", Admin.deleteCluster({}), {
              timeout: clusterCallTimeout,
            });
            yield* deleteDomainZone(props, api);
          }),
        );
      }, Effect.provideContext(context)),
    });
  }),
);
