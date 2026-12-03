// Technitium servers for the tests: containers of the version infra-as-script pins, on an internal Docker network
// of their own. They have no way out (no route, and Docker's DNS answers only the network's names), search no domain
// and have no forwarders unless a test sets a dead one. Each serves its web service over HTTPS with a certificate
// from a CA made for the run, which the tests' HTTP client trusts.
import { Resolver } from "node:dns/promises";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Function from "effect/Function";
import * as Hash from "effect/Hash";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Str from "effect/String";
import * as Owner from "../../src/Owner.ts";
import * as Process from "../../src/Process.ts";

/** infra-as-script's `services/technitium/versions.yml`. */
export const image = "docker.io/technitium/dns-server:15.6.2";

export const username = "admin";

export interface Node {
  readonly name: string;
  readonly container: string;
  /** The web service, as this computer reaches it. */
  readonly url: string;
  /** The container's address on the network. */
  readonly address: string;
}

export class NodeFixtureError extends Schema.TaggedError<
  NodeFixtureError,
  { readonly brand: unique symbol }
>()("NodeFixtureError", { message: Schema.String }) {}

const docker = (args: ReadonlyArray<string>) =>
  Process.run("docker", args).pipe(Effect.map(Str.trim));

const openssl = (args: ReadonlyArray<string>) => Process.run("openssl", args).pipe(Effect.asVoid);

const hex = (n: number) => Str.padStart((n >>> 0).toString(16), 8, "0");

/** Bun's fetch options that trust the run's CA, for any of its certificates (they name the nodes, not addresses). */
export const requestInit = (ca: string): BunFetchRequestInit => ({
  tls: { ca, checkServerIdentity: () => undefined },
});

/** Technitium's answer: `status` is `ok` or an error; a login also has a `token`. */
const Envelope = Schema.Struct({
  status: Schema.String,
  errorMessage: Schema.optional(Schema.String),
  token: Schema.optional(Schema.String),
  response: Schema.optional(Schema.Unknown),
});

/** Posts `params` to `path` on the web service at `url`, trusting the run's CA. Fails unless the answer is `ok`. */
const post = (
  client: HttpClient.HttpClient,
  ca: string,
  url: string,
  endpoint: string,
  params: { readonly [key: string]: string },
  token?: string,
) =>
  HttpClientRequest.post(`${url}/api/${endpoint}`).pipe(
    HttpClientRequest.bodyUrlParams(params),
    (request) => (token === undefined ? request : HttpClientRequest.bearerToken(request, token)),
    HttpClient.execute,
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Envelope)),
    Effect.filterOrFail(
      (body) => body.status === "ok",
      (body) =>
        NodeFixtureError.make({
          message: `${endpoint} at ${url}: ${body.errorMessage ?? body.status}`,
        }),
    ),
    Effect.mapError((error) =>
      Schema.is(NodeFixtureError)(error)
        ? error
        : NodeFixtureError.make({ message: `${endpoint} at ${url}: ${error.message}` }),
    ),
    Effect.provideService(FetchHttpClient.RequestInit, requestInit(ca)),
    Effect.provideService(HttpClient.HttpClient, client),
  );

/**
 * Starts the network and the CA for the enclosing scope; `start` adds a server. Closing the scope removes every
 * server and the network; a killed run's are removed by the next run (`Owner.sweep`).
 */
export const make = Effect.fn("TechnitiumNodes.make")(function* (password: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const client = yield* HttpClient.HttpClient;
  yield* Owner.sweep;
  const run = yield* Random.nextIntBetween(0, 0xffffffff);
  const prefix = `iae-tn-${hex(Hash.string(import.meta.dirname))}-${hex(run)}`;
  const labels = ["--label", `${Owner.label}=${yield* Owner.labelValue}`];
  const directory = yield* fs.makeTempDirectoryScoped({
    prefix: yield* Owner.prefix("iae-technitium"),
  });
  const file = (name: string) => path.join(directory, name);
  yield* openssl([
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:P-256",
    "-nodes",
    "-keyout",
    file("ca.key"),
    "-out",
    file("ca.pem"),
    "-days",
    "1",
    "-subj",
    "/CN=iae-technitium-test-ca",
  ]);
  const ca = yield* fs.readFileString(file("ca.pem"));

  const outer = yield* Scope.Scope;
  const scope = yield* Scope.fork(outer, "sequential");
  const network = yield* Effect.acquireRelease(
    docker(["network", "create", "--internal", ...labels, prefix]).pipe(Effect.as(prefix)),
    (name) => docker(["network", "rm", name]).pipe(Effect.orDie),
  ).pipe(Scope.provide(scope));
  const containers = yield* Ref.make<ReadonlyArray<string>>([]);
  yield* Effect.acquireRelease(Effect.void, () =>
    Effect.gen(function* () {
      const all = yield* Ref.get(containers);
      if (all.length > 0) yield* docker(["rm", "--force", "--volumes", ...all]);
    }).pipe(Effect.orDie),
  ).pipe(Scope.provide(scope));
  const generation = yield* Ref.make(0);

  const addressOf = (container: string) =>
    docker([
      "inspect",
      "--format",
      `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`,
      container,
    ]);

  /** Logs in to the web service at `url`; the session token. */
  const login = (url: string) =>
    post(client, ca, url, "user/login", { user: username, pass: password }).pipe(
      Effect.flatMap((body) =>
        body.token === undefined
          ? NodeFixtureError.make({ message: `${url} answered a login without a token` })
          : Effect.succeed(body.token),
      ),
    );

  /** Waits until the web service takes a login. */
  const answering = (url: string) =>
    login(url).pipe(
      Effect.retry({
        schedule: Schedule.spaced("500 millis").pipe(Schedule.upTo({ duration: "90 seconds" })),
      }),
      Effect.asVoid,
    );

  /** Starts server `name` on an empty volume: a new node, or one rebuilt. */
  const start = Effect.fnUntraced(function* (name: string) {
    const n = yield* Ref.updateAndGet(generation, (value) => value + 1);
    const container = `${prefix}-${name}-${n}`;
    yield* openssl([
      "req",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-keyout",
      file(`${container}.key`),
      "-out",
      file(`${container}.csr`),
      "-subj",
      `/CN=${name}`,
    ]);
    yield* fs.writeFileString(file(`${container}.ext`), `subjectAltName=DNS:${name}\n`);
    yield* openssl([
      "x509",
      "-req",
      "-in",
      file(`${container}.csr`),
      "-CA",
      file("ca.pem"),
      "-CAkey",
      file("ca.key"),
      "-CAcreateserial",
      "-out",
      file(`${container}.pem`),
      "-days",
      "1",
      "-extfile",
      file(`${container}.ext`),
    ]);
    yield* openssl([
      "pkcs12",
      "-export",
      "-out",
      file(`${container}.pfx`),
      "-inkey",
      file(`${container}.key`),
      "-in",
      file(`${container}.pem`),
      "-passout",
      "pass:test",
    ]);
    yield* fs.chmod(file(`${container}.pfx`), 0o644);
    yield* Ref.update(containers, Arr.append(container));
    yield* docker([
      "run",
      "--detach",
      ...labels,
      "--name",
      container,
      "--hostname",
      name,
      "--network",
      network,
      "--dns-search",
      ".",
      "--volume",
      `${file(`${container}.pfx`)}:/etc/dns-tls/node.pfx:ro`,
      "--env",
      `DNS_SERVER_DOMAIN=${name}`,
      "--env",
      `DNS_SERVER_ADMIN_PASSWORD=${password}`,
      "--env",
      "DNS_SERVER_WEB_SERVICE_ENABLE_HTTPS=true",
      "--env",
      "DNS_SERVER_WEB_SERVICE_TLS_CERTIFICATE_PATH=/etc/dns-tls/node.pfx",
      "--env",
      "DNS_SERVER_WEB_SERVICE_TLS_CERTIFICATE_PASSWORD=test",
      image,
    ]);
    return yield* ready(name, container);
  });

  const ready = Effect.fnUntraced(function* (name: string, container: string) {
    const address = yield* addressOf(container);
    const node: Node = { name, container, url: `https://${address}:53443`, address };
    yield* answering(node.url);
    return node;
  });

  /** Stops the server; its volume stays. */
  const stop = (node: Node) => docker(["stop", "--time", "1", node.container]).pipe(Effect.asVoid);
  /** Starts a stopped server again, with the configuration it had. Its address may change. */
  const restart = (node: Node) =>
    docker(["start", node.container]).pipe(Effect.andThen(ready(node.name, node.container)));
  /** Removes the server and its volume, for good. */
  const remove = (node: Node) =>
    docker(["rm", "--force", "--volumes", node.container]).pipe(
      Effect.andThen(
        Ref.update(
          containers,
          Arr.filter((name) => name !== node.container),
        ),
      ),
    );

  /** Calls the web service of `node` directly, past the provider; the answer's `response`. */
  const api = (node: Node, endpoint: string, params: { readonly [key: string]: string } = {}) =>
    login(node.url).pipe(
      Effect.flatMap((token) => post(client, ca, node.url, endpoint, params, token)),
      Effect.map((body) => body.response),
    );

  return { ca, network, start, stop, restart, remove, api };
});

/** The IPv4 addresses `server` answers for `name`; an empty list when it answers none, or not at all. */
export const resolve4: {
  (name: string): (server: string) => Effect.Effect<ReadonlyArray<string>>;
  (server: string, name: string): Effect.Effect<ReadonlyArray<string>>;
} = Function.dual(2, (server: string, name: string) =>
  Effect.sync(() => {
    const resolver = new Resolver({ timeout: 2000, tries: 1 });
    resolver.setServers([server]);
    return resolver;
  }).pipe(
    Effect.flatMap((resolver) =>
      Effect.tryPromise({
        try: () => resolver.resolve4(name),
        catch: (cause) => NodeFixtureError.make({ message: String(cause) }),
      }),
    ),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  ),
);
