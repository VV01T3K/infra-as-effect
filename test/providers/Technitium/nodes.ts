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
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { technitiumImage } from "../../../src/Dns/Technitium.ts";
import { alpineImage, docker, eventually, imageRef } from "../../fixtures/Docker.ts";
import * as FixtureStack from "../../fixtures/Stack.ts";
import * as Tls from "../../fixtures/Tls.ts";

/** The version the lab runs, pinned by digest. */
export const image = imageRef(technitiumImage);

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

/** Bun's fetch options that trust the run's CA alone. */
export const requestInit = (ca: string): BunFetchRequestInit => ({ tls: { ca } });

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
  readonly address: string;
  readonly certificate: string;
}

/** The address of the `n`th server, from 1, in `subnet`, whose first address is the bridge's. */
const addressIn = (subnet: string, n: number) => {
  const [base] = Str.split(subnet, "/");
  const bytes = Str.split(base, ".");
  return Arr.join([...Arr.take(bytes, 3), `${Number(bytes[3]) + 1 + n}`], ".");
};

/**
 * Starts the network and the CA for the enclosing scope; `start` adds a server. Closing the scope removes every
 * server and the network; a killed run's are removed by the next run (the fixture stack, test/fixtures/Stack.ts).
 * `testFile` gives the caller names of its own: test files run at the same time.
 */
export const make = Effect.fn("TechnitiumNodes.make")(function* (
  testFile: string,
  password: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const client = yield* HttpClient.HttpClient;
  const prefix = `iae-tn-${testFile}-${yield* FixtureStack.worktree}`;
  const stack = yield* FixtureStack.make(`technitium-${testFile}`, Docker.providers());
  // The stack's own: the servers mount their certificates from it.
  const { directory } = stack;
  const ca = yield* Tls.makeCa(directory);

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
              Effect.gen(function* () {
                // The address is this container's, which stays when the server in its network stops: calls to a
                // stopped server are refused at once, where a stopped container's address answers nothing.
                const holder = yield* Docker.Container(`${server.container}-address`, {
                  name: `${server.container}-address`,
                  image: imageRef(alpineImage),
                  command: ["sleep", "infinity"],
                  hostname: server.name,
                  networks: [{ name: bridge.name, ipv4Address: server.address }],
                  dnsSearch: ["."],
                  stopTimeout: 0,
                  start: true,
                });
                yield* Docker.Container(server.container, {
                  name: server.container,
                  image,
                  networkMode: { container: holder.id },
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
                });
              }),
            { concurrency: "unbounded" },
          );
          return subnet;
        }),
      ),
    ),
  );
  const subnet = yield* declare;
  const generation = yield* Ref.make(0);

  /** Logs in to the web service at `url`; the session token. */
  const login = (url: string) =>
    post(client, ca, url, "user/login", { user: username, pass: password }).pipe(
      Effect.flatMap((body) =>
        body.token === undefined
          ? NodeFixtureError.make({ message: `${url} answered a login without a token` })
          : Effect.succeed(body.token),
      ),
    );

  /** Generates a server certificate and appends the server to the fixture stack without deploying yet. */
  const prepareServer = Effect.fnUntraced(function* (name: string) {
    const n = yield* Ref.updateAndGet(generation, Num.increment);
    const container = `${prefix}-${name}-${n}`;
    const address = addressIn(subnet, n);
    const cert = yield* Tls.certificate({
      directory,
      name,
      addresses: [address],
      file: container,
      passphrase: "test",
    });
    yield* fs.chmod(cert.pfxPath, 0o644);
    const server: Server = { name, container, address, certificate: cert.pfxPath };
    yield* Ref.update(servers, Arr.append(server));
    return server;
  });

  /** Starts servers in `names` together on empty volumes, waiting for all of them in parallel. */
  const startAll = Effect.fnUntraced(function* (names: ReadonlyArray<string>) {
    const added = yield* Effect.forEach(names, prepareServer, { concurrency: 1 });
    yield* declare;
    return yield* Effect.forEach(added, ready, {
      concurrency: "unbounded",
    });
  });

  /** Starts server `name` on an empty volume, at an address no server had: a new node, or one rebuilt. */
  const start = Effect.fnUntraced(function* (name: string) {
    const server = yield* prepareServer(name);
    yield* declare;
    return yield* ready(server);
  });

  /** The node, once its web service takes a login. */
  const ready = ({ name, container, address }: Pick<Node, "name" | "container" | "address">) => {
    const node: Node = { name, container, url: `https://${address}:53443`, address };
    return login(node.url).pipe(eventually({ container }), Effect.as(node));
  };

  /** Starts a stopped server again, with the configuration it had. */
  const restart = (node: Node) =>
    docker(["start", node.container]).pipe(Effect.andThen(ready(node)));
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

/** Node's codes for an answer without an address: not for no answer at all. */
const noAddress = /ENOTFOUND|ENODATA|ESERVFAIL/;

/** The IPv4 addresses `server` answers for `name`; fails when it doesn't answer. */
export const resolve4: {
  (name: string): (server: string) => Effect.Effect<ReadonlyArray<string>, NodeFixtureError>;
  (server: string, name: string): Effect.Effect<ReadonlyArray<string>, NodeFixtureError>;
} = Function.dual(2, (server: string, name: string) =>
  Effect.sync(() => {
    const resolver = new Resolver({ timeout: 2000, tries: 1 });
    resolver.setServers([server]);
    return resolver;
  }).pipe(
    Effect.flatMap((resolver) =>
      Effect.tryPromise({
        try: (): Promise<ReadonlyArray<string>> => resolver.resolve4(name),
        catch: (cause) => NodeFixtureError.make({ message: `${server}: ${String(cause)}` }),
      }),
    ),
    Effect.catchIf(
      (error) => noAddress.test(error.message),
      () => Effect.succeed([]),
    ),
  ),
);
