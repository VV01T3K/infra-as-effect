import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Pem from "./lib/Pem.ts";

/**
 * Who reaches a route. `public`: from the internet, through the tunnel; CrowdSec refuses every request while it
 * can't be asked (fail closed). `lan`: from the lab's own networks; requests pass while CrowdSec is down (fail open),
 * so an outage of CrowdSec doesn't lock the owner out of the admin pages.
 */
export type Exposure = "public" | "lan";

export interface Host {
  /** The address the lab reaches it at: an IPv4 address or a DNS name. */
  readonly address: string;
}

/** How a backend served over HTTPS proves itself. */
export interface BackendTls {
  /** The name its certificate is for, checked whatever address the host has. */
  readonly serverName: string;
  /** PEM of the CA its certificate must come from: the only one trusted for it. */
  readonly ca: string;
}

export interface Backend<HostName extends string> {
  /** The host it runs on. */
  readonly host: HostName;
  /**
   * Its container's name, for a service on the proxy's own machine that publishes no port: the proxy joins its Docker
   * network and reaches it by this name. None: at the host's address.
   */
  readonly container?: string;
  /** The port it serves on. */
  readonly port: number;
  /** Served over HTTPS, with a certificate from `tls.ca`; none: plain HTTP. */
  readonly tls?: BackendTls;
}

export interface Route<BackendName extends string> {
  /** The backend it sends requests to. */
  readonly backend: BackendName;
  /** Who reaches it; also which domain its name is under. */
  readonly exposure: Exposure;
}

export interface Inventory<
  HostName extends string = string,
  BackendName extends string = string,
  RouteName extends string = string,
> {
  /** The domain each exposure's names are under: a route `x` answers at `x.<domain>`. */
  readonly domains: { readonly [E in Exposure]: string };
  readonly hosts: { readonly [H in HostName]: Host };
  /** Each backend names a host of `hosts`. */
  readonly backends: { readonly [B in BackendName]: Backend<NoInfer<HostName>> };
  /** By name, the first label of its host name; each names a backend of `backends`. */
  readonly routes: { readonly [R in RouteName]: Route<NoInfer<BackendName>> };
}

/** An inventory made by `make`, so with its names checked. A private constructor and field keep copies out. */
export class Checked<
  HostName extends string = string,
  BackendName extends string = string,
  RouteName extends string = string,
> {
  readonly #inventory: Inventory<HostName, BackendName, RouteName>;
  private constructor(inventory: Inventory<HostName, BackendName, RouteName>) {
    this.#inventory = inventory;
  }
  /** The only way to make one: `make`. */
  static make<
    const HostName extends string,
    const BackendName extends string,
    const RouteName extends string,
  >(
    inventory: Inventory<HostName, BackendName, RouteName>,
  ): Checked<HostName, BackendName, RouteName> {
    return new Checked(inventory);
  }
  get inventory(): Inventory<HostName, BackendName, RouteName> {
    return this.#inventory;
  }
}

/**
 * An inventory, with its names checked: a backend whose `host` is not a key of `hosts`, or a route whose `backend`
 * is not a key of `backends`, does not compile. Components take only what it returns, so an inventory built
 * another way can't skip the check.
 *
 * @example
 * ```typescript
 * const lab = Inventory.make({
 *   domains: { public: "example.test", lan: "lab.example.test" },
 *   hosts: { web: { address: "10.0.0.5" } },
 *   backends: { blog: { host: "web", port: 8080 } },
 *   routes: { blog: { backend: "blog", exposure: "public" } },
 * });
 * ```
 */
export const make = <
  const HostName extends string,
  const BackendName extends string,
  const RouteName extends string,
>(
  inventory: Inventory<HostName, BackendName, RouteName>,
): Checked<HostName, BackendName, RouteName> => Checked.make(inventory);

/** One or more routes of the inventory can't work. */
export class InvalidRoutes extends Schema.TaggedError<
  InvalidRoutes,
  { readonly brand: unique symbol }
>()("InvalidRoutes", {
  /** `route` names the route, or `domains.<exposure>` for a domain. */
  problems: Schema.Array(Schema.Struct({ route: Schema.String, problem: Schema.String })),
}) {
  override get message(): string {
    return `invalid routes: ${Arr.join(
      Arr.map(this.problems, ({ route, problem }) => `${route}: ${problem}`),
      "; ",
    )}`;
  }
}

/** A route with what it reaches looked up and checked. */
export interface ResolvedRoute {
  readonly name: string;
  readonly exposure: Exposure;
  /** `<name>.<domain>`. */
  readonly hostName: string;
  /** Its exposure's domain. */
  readonly domain: string;
  /** The backend's name. */
  readonly backend: string;
  /** The backend's address: `http://<host's address or container>:<port>`, or `https://` with `tls`. */
  readonly url: string;
  /** How the backend proves itself, when it serves HTTPS. */
  readonly tls?: BackendTls;
}

const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** Whether `name` is one DNS label: lowercase letters, digits, inner hyphens. */
export const isLabel = (name: string) => label.test(name);
/** A host name: DNS labels, the last not all digits (so `10.0.0.256` is a bad address, not a name). */
const isDnsName = (name: string) => {
  const labels = Str.split(name, ".");
  return (
    name.length <= 253 &&
    Arr.every(labels, (part) => label.test(part)) &&
    !/^\d+$/.test(Arr.lastNonEmpty(labels))
  );
};
const ipv4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
/** Whether `address` is an IPv4 address. */
export const isIpv4 = (address: string) => ipv4.test(address);

interface Problem {
  readonly route: string;
  readonly problem: string;
}

/** The route `name`, resolved, or why it can't work. */
const resolve = (
  inventory: Inventory,
  [name, route]: readonly [string, Route<string>],
): Result.Result<ResolvedRoute, ReadonlyArray<Problem>> => {
  const failure = (found: ReadonlyArray<string>) =>
    Result.fail(Arr.map(found, (problem) => ({ route: name, problem })));
  const problems: Array<string> = [];
  if (!label.test(name)) {
    problems.push(`"${name}" is not a DNS label (lowercase letters, digits, inner hyphens)`);
  }
  const domain = route.exposure === "public" ? inventory.domains.public : inventory.domains.lan;
  const hostName = `${name}.${domain}`;
  // A bad domain is reported once, for the inventory (`routes`).
  if (label.test(name) && isDnsName(domain) && !isDnsName(hostName)) {
    problems.push(`"${hostName}" is longer than a DNS name may be (253)`);
  }
  // Also a name in Traefik's settings (an HTTPS backend's transport), where `@` and `{{` mean something.
  if (!label.test(route.backend)) {
    problems.push(
      `backend "${route.backend}" is not a DNS label (lowercase letters, digits, inner hyphens)`,
    );
  }
  const backend = Option.getOrUndefined(Record.get(inventory.backends, route.backend));
  if (backend === undefined) {
    return failure([...problems, `names no backend "${route.backend}"`]);
  }
  if (!Number.isInteger(backend.port) || backend.port < 1 || backend.port > 65_535) {
    problems.push(`backend "${route.backend}" has no valid port (${backend.port})`);
  }
  const host = Option.getOrUndefined(Record.get(inventory.hosts, backend.host));
  if (host === undefined) {
    return failure([...problems, `backend "${route.backend}" names no host "${backend.host}"`]);
  }
  if (!ipv4.test(host.address) && !isDnsName(host.address)) {
    problems.push(`host "${backend.host}" has no valid address ("${host.address}")`);
  }
  const { tls, container } = backend;
  if (container !== undefined && !label.test(container)) {
    problems.push(`backend "${route.backend}" has no valid container name ("${container}")`);
  }
  if (tls !== undefined && !isDnsName(tls.serverName)) {
    problems.push(`backend "${route.backend}" has no valid tls.serverName ("${tls.serverName}")`);
  }
  // Rendered anew: Traefik drops a CA it can't read whole, and with no other CA left it trusts nothing for the backend,
  // which only shows at the first request.
  const ca = tls === undefined ? Option.none() : Pem.certificates(tls.ca);
  if (tls !== undefined && Option.isNone(ca)) {
    problems.push(`backend "${route.backend}" has no PEM certificates alone in tls.ca`);
  }
  return Arr.isArrayNonEmpty(problems)
    ? failure(problems)
    : Result.succeed({
        name,
        exposure: route.exposure,
        hostName,
        domain,
        backend: route.backend,
        url: `${tls === undefined ? "http" : "https"}://${container ?? host.address}:${backend.port}`,
        ...(tls === undefined || Option.isNone(ca) ? {} : { tls: { ...tls, ca: ca.value } }),
      });
};

const exposures: ReadonlyArray<Exposure> = ["public", "lan"];
/** Where DNS-01 puts its TXT record for a domain's wildcard certificate. */
const challenge = "_acme-challenge.";

/** Why `domain` can't have a wildcard certificate, or nothing. */
const domainProblem = (domain: string) => {
  if (!isDnsName(domain)) return `"${domain}" is not a DNS name`;
  if (challenge.length + domain.length > 253) {
    return `"${challenge}${domain}", its certificate's challenge, is longer than a DNS name may be (253)`;
  }
  return undefined;
};

/**
 * Every route, sorted by name, with its host name and its backend's address; or every problem found: a domain, a
 * route's name or a host's address that is not a DNS name (or an IPv4 address), a port out of range. Both domains
 * are checked, with routes or without: Traefik asks a certificate for each.
 */
export const routes = Effect.fn("Inventory.routes")(function* (checked: Checked) {
  const { inventory } = checked;
  const domainProblems = Arr.flatMap(exposures, (exposure) => {
    const problem = domainProblem(
      exposure === "public" ? inventory.domains.public : inventory.domains.lan,
    );
    return problem === undefined ? [] : [{ route: `domains.${exposure}`, problem }];
  });
  const [resolved, failures] = Arr.separate(
    Arr.map(
      Arr.sortWith(Record.toEntries(inventory.routes), ([name]) => name, Order.String),
      (entry) => resolve(inventory, entry),
    ),
  );
  const problems = [...domainProblems, ...Arr.flatten(failures)];
  if (Arr.isArrayNonEmpty(problems)) return yield* InvalidRoutes.make({ problems });
  return resolved;
});
