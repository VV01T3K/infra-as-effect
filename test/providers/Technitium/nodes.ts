// Technitium servers on an internal network with no way out, searching no domain, serving HTTPS with a certificate
// from a CA made for the run.
import { Resolver } from "node:dns/promises";
import * as Docker from "@alchemy.run/docker";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Function from "effect/Function";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Num from "effect/Number";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Process from "../../../src/lib/Process.ts";
import { addressOn, docker, eventually } from "../../fixtures/Docker.ts";
import * as FixtureStack from "../../fixtures/Stack.ts";

/** The version the lab runs (infra-as-script's `services/technitium/versions.yml`). */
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

const openssl = (args: ReadonlyArray<string>) => Process.run("openssl", args).pipe(Effect.asVoid);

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

/** Stops the server; its data stays. */
const stop = (node: Node) => docker(["stop", "--time", "1", node.container]).pipe(Effect.asVoid);

/** A server as the fixture stack declares it. */
interface Server {
  readonly name: string;
  readonly container: string;
  readonly certificate: string;
}

/**
 * Starts the network and the CA for the enclosing scope; `start` adds a server. Closing the scope removes every
 * server and the network; a killed run's are removed by the next run (the fixture stack, test/fixtures/Stack.ts).
 */
export const make = Effect.fn("TechnitiumNodes.make")(function* (password: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const client = yield* HttpClient.HttpClient;
  const prefix = `iae-tn-${yield* FixtureStack.worktree}`;
  const stack = yield* FixtureStack.make("technitium-nodes", Docker.providers());
  // The stack's own: the servers mount their certificates from it.
  const { directory } = stack;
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

  const network = prefix;
  const servers = yield* Ref.make<ReadonlyArray<Server>>([]);
  /** Declares the network and every server in `servers`. */
  const declare = Ref.get(servers).pipe(
    Effect.flatMap((all) =>
      stack.deployOnSubnet((subnet) =>
        Effect.gen(function* () {
          const bridge = yield* Docker.Network("network", {
            name: network,
            internal: true,
            ipam: { config: [{ subnet }] },
          });
          yield* Effect.forEach(
            all,
            (server) =>
              Docker.Container(server.container, {
                name: server.container,
                image,
                hostname: server.name,
                networks: [{ name: bridge.name }],
                dnsSearch: ["."],
                volumes: [
                  {
                    hostPath: server.certificate,
                    containerPath: "/etc/dns-tls/node.pfx",
                    readOnly: true,
                  },
                ],
                environment: {
                  DNS_SERVER_DOMAIN: server.name,
                  DNS_SERVER_ADMIN_PASSWORD: password,
                  DNS_SERVER_WEB_SERVICE_ENABLE_HTTPS: "true",
                  DNS_SERVER_WEB_SERVICE_TLS_CERTIFICATE_PATH: "/etc/dns-tls/node.pfx",
                  DNS_SERVER_WEB_SERVICE_TLS_CERTIFICATE_PASSWORD: "test",
                },
                stopTimeout: 0,
                start: true,
              }),
            { concurrency: "unbounded" },
          );
        }),
      ),
    ),
    Effect.asVoid,
  );
  yield* declare;
  const generation = yield* Ref.make(0);

  const addressOf = (container: string) => addressOn(container, network);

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
    login(url).pipe(eventually({ within: "90 seconds" }), Effect.asVoid);

  /** Generates a server certificate and appends the server to the fixture stack without deploying yet. */
  const prepareServer = Effect.fnUntraced(function* (name: string) {
    const n = yield* Ref.updateAndGet(generation, Num.increment);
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
    const server: Server = { name, container, certificate: file(`${container}.pfx`) };
    yield* Ref.update(servers, Arr.append(server));
    return server;
  });

  /** Starts servers in `names` together on empty volumes, waiting for all of them in parallel. */
  const startAll = Effect.fnUntraced(function* (names: ReadonlyArray<string>) {
    const added = yield* Effect.forEach(names, prepareServer, { concurrency: 1 });
    yield* declare;
    return yield* Effect.forEach(added, (server) => ready(server.name, server.container), {
      concurrency: "unbounded",
    });
  });

  /** Starts server `name` on an empty volume: a new node, or one rebuilt. */
  const start = Effect.fnUntraced(function* (name: string) {
    const server = yield* prepareServer(name);
    yield* declare;
    return yield* ready(server.name, server.container);
  });

  const ready = Effect.fnUntraced(function* (name: string, container: string) {
    const address = yield* addressOf(container);
    const node: Node = { name, container, url: `https://${address}:53443`, address };
    yield* answering(node.url);
    return node;
  });

  /** Starts a stopped server again, with the configuration it had. Its address may change. */
  const restart = (node: Node) =>
    docker(["start", node.container]).pipe(Effect.andThen(ready(node.name, node.container)));
  /** Removes the server and its data, for good. */
  const remove = (node: Node) =>
    Ref.update(
      servers,
      Arr.filter((server) => server.container !== node.container),
    ).pipe(Effect.andThen(declare), Effect.asVoid);

  /** Calls the web service of `node` directly, past the provider; the answer's `response`. */
  const api = (node: Node, endpoint: string, params: { readonly [key: string]: string } = {}) =>
    login(node.url).pipe(
      Effect.flatMap((token) => post(client, ca, node.url, endpoint, params, token)),
      Effect.map((body) => body.response),
    );

  return { ca, network, start, startAll, stop, restart, remove, api };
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
