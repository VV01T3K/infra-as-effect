// The lab's edge at Cloudflare (infra-as-script set it by hand, quirk 13): the tunnel and its routes, a DNS record
// per public route, more records of the zone, the WAF's custom rules and Access in front of chosen routes. All of it
// through Alchemy's Cloudflare resources; cloudflared, the tunnel's connector, runs next to Traefik
// (Cloudflared.ts) with the tunnel's token.
//
// Every public route of the inventory gets an ingress rule and a proxied CNAME to the tunnel; nothing else reaches
// the tunnel (its last rule answers 404). The origin is the proxy as cloudflared reaches it: a fixed address, or a
// DNS name ending in a dot, so the containers' search domain never turns it into another host (quirk 12). It is
// dialled over HTTPS with each route's own name as the TLS server name, so Traefik picks the route's certificate
// and checks it like any client's.
import * as Access from "@alchemy.run/cloudflare/Access";
import * as Dns from "@alchemy.run/cloudflare/DNS";
import * as Ruleset from "@alchemy.run/cloudflare/Ruleset";
import * as Tunnel from "@alchemy.run/cloudflare/Tunnel";
import * as Zone from "@alchemy.run/cloudflare/Zone";
import * as Namespace from "alchemy/Namespace";
import * as Output from "alchemy/Output";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Inventory from "../Inventory.ts";

/** A record of the zone besides the routes' own: a TXT that stops a wildcard answering under a name, say. */
export interface EdgeRecord {
  /** Its full name. */
  readonly name: string;
  readonly type: "A" | "AAAA" | "CNAME" | "TXT";
  readonly content: string;
  /** @default false */
  readonly proxied?: boolean;
}

/** A custom rule of the zone's WAF (phase `http_request_firewall_custom`), in the order they run. */
export interface FirewallRule {
  /** Names the rule; also the rule's reference, so it must be unique. */
  readonly description: string;
  /** A Cloudflare rules-language expression. */
  readonly expression: string;
  readonly action: "block" | "managed_challenge" | "js_challenge" | "challenge" | "log";
}

/** Access in front of a public route: who may open it, checked by Cloudflare before the tunnel. */
export interface AccessRule {
  /** A public route of the inventory. */
  readonly route: string;
  /** Who is let in, e.g. `[{ email: "owner@example.com" }]`. */
  readonly include: ReadonlyArray<Access.PolicyRuleInput>;
  /** @default "24h" */
  readonly sessionDuration?: string;
}

export interface EdgeProps {
  /** Its public routes get the tunnel's ingress rules and the records. */
  readonly inventory: Inventory.Checked;
  /** The Cloudflare zone the public domain is in, by name. */
  readonly zone: string;
  /** The tunnel's name; an existing tunnel of that name is the one used. */
  readonly tunnel: string;
  /** The proxy, as cloudflared reaches it: an IPv4 address, or a DNS name ending in a dot. */
  readonly origin: string;
  readonly records?: ReadonlyArray<EdgeRecord>;
  /**
   * The zone's custom WAF rules, all of them: writing them writes the whole phase, so a rule not listed here (one set
   * by hand) is removed, shown in the plan only as a change of the ruleset. Alchemy's Ruleset compares the declared
   * rules with the last deploy's, not with the zone: a rule added by hand plans nothing and stays until the declared
   * rules next change. Copy the zone's rules here first.
   */
  readonly firewall?: ReadonlyArray<FirewallRule>;
  readonly access?: ReadonlyArray<AccessRule>;
}

export class InvalidEdge extends Schema.TaggedError<
  InvalidEdge,
  { readonly brand: unique symbol }
>()("InvalidEdge", { problems: Schema.Array(Schema.String) }) {
  override get message(): string {
    return `invalid edge: ${Arr.join(this.problems, "; ")}`;
  }
}

const ipv4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** A fully qualified name: DNS labels and the root's dot, which no search domain is added to. */
const isRooted = (name: string) =>
  Str.endsWith(".")(name) &&
  name.length <= 254 &&
  Arr.every(Str.split(Str.slice(0, -1)(name), "."), (part) => label.test(part));

/** Why `origin` can't be the tunnel's origin, or nothing. */
export const originProblem = (origin: string) =>
  ipv4.test(origin) || isRooted(origin)
    ? undefined
    : `origin "${origin}" is neither an IPv4 address nor a DNS name ending in a dot`;

/** The tunnel's ingress rules: each public route to the origin over HTTPS with its own name, then 404. */
const ingress = (
  routes: ReadonlyArray<Inventory.ResolvedRoute>,
  origin: string,
): Array<Tunnel.Tunnel.IngressRule> => [
  ...Arr.map(routes, (route) => ({
    hostname: route.hostName,
    service: `https://${origin}`,
    originRequest: { originServerName: route.hostName, httpHostHeader: route.hostName },
  })),
  { service: "http_status:404" },
];

/** Where a proxied CNAME sends a name to the tunnel. */
const tunnelTarget = (tunnelId: string) => `${tunnelId}.cfargotunnel.com`;

/**
 * The edge: the tunnel with an ingress rule per public route, a proxied CNAME per public route, `records`, the WAF
 * rules and Access. Fails with `InvalidEdge` (or `Inventory.InvalidRoutes`), declaring nothing, when the origin or
 * an Access rule can't work. Returns the tunnel, whose `token` cloudflared runs with.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const Edge = (id: string, props: EdgeProps) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const all = yield* Inventory.routes(props.inventory);
      const routes = Arr.filter(all, (route) => route.exposure === "public");
      const publicNames = Arr.map(routes, (route) => route.name);
      const problems = [
        ...Arr.fromNullishOr(originProblem(props.origin)),
        ...Arr.flatMap(props.access ?? [], (rule) =>
          Arr.contains(publicNames, rule.route)
            ? []
            : [`access: "${rule.route}" is no public route`],
        ),
      ];
      if (Arr.isArrayNonEmpty(problems)) return yield* InvalidEdge.make({ problems });

      const zone = Zone.Zone.lookup({ name: props.zone });
      const tunnel = yield* Tunnel.Tunnel("tunnel", {
        name: props.tunnel,
        configSrc: "cloudflare",
        ingress: ingress(routes, props.origin),
      });

      for (const route of routes) {
        yield* Dns.Record(`route-${route.name}`, {
          zoneId: zone.zoneId,
          name: route.hostName,
          type: "CNAME",
          content: Output.map(tunnel.tunnelId, tunnelTarget),
          proxied: true,
        });
      }
      for (const record of props.records ?? []) {
        yield* Dns.Record(`record-${record.type}-${record.name}`, {
          zoneId: zone.zoneId,
          name: record.name,
          type: record.type,
          content: record.content,
          proxied: record.proxied ?? false,
        });
      }

      if (props.firewall !== undefined) {
        yield* Ruleset.Ruleset("firewall", {
          zone,
          phase: "http_request_firewall_custom",
          name: "infra-as-effect custom rules",
          rules: Arr.map(props.firewall, (rule) => ({
            description: rule.description,
            ref: rule.description,
            expression: rule.expression,
            action: rule.action,
            enabled: true,
          })),
        });
      }

      for (const rule of props.access ?? []) {
        // Checked above: every Access rule names a public route.
        const hostName = `${rule.route}.${props.inventory.inventory.domains.public}`;
        yield* Access.Application(`access-${rule.route}`, {
          type: "self_hosted",
          name: hostName,
          domain: hostName,
          sessionDuration: rule.sessionDuration ?? "24h",
          policies: [{ decision: "allow", include: [...rule.include] }],
        });
      }

      return { tunnel };
    }),
  );
