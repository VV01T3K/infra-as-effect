import { describe, expect, test } from "bun:test";
import * as net from "node:net";
import * as Proxmox from "@distilled.cloud/proxmox";
import * as ProxmoxAccess from "@distilled.cloud/proxmox/access";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Str from "effect/String";
import * as Access from "../../../src/providers/Proxmox/Access.ts";
import { ProxmoxForbidden } from "../../../src/providers/Proxmox/Errors.ts";
import { proxmoxHttpClient } from "../../../src/providers/Proxmox/Http.ts";
import { LiveNode } from "../../../src/providers/Proxmox/Live.ts";
import { ProxmoxNode } from "../../../src/providers/Proxmox/Node.ts";

const okResponse = (request: HttpClientRequest.HttpClientRequest, body = '{"data":"ok"}') =>
  HttpClientResponse.fromWeb(
    request,
    new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
  );

const transportError = (request: HttpClientRequest.HttpClientRequest, description = "ECONNRESET") =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.TransportError({ request, description }),
  });

const withLoopbackServer = <A, E, R>(
  onRequest: (
    socket: net.Socket,
    context: { readonly connection: number; readonly requestOnConnection: number },
  ) => void,
  use: (url: string, getConnections: () => number) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.callback<{
      readonly server: net.Server;
      readonly sockets: Set<net.Socket>;
      readonly port: number;
      readonly getConnections: () => number;
    }>((resume) => {
      let connections = 0;
      const sockets = new Set<net.Socket>();
      const server = net.createServer((socket) => {
        const connection = ++connections;
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
        let requestOnConnection = 0;
        let buffer = "";
        socket.on("data", (chunk) => {
          buffer += chunk.toString("latin1");
          let headerEnd = Str.indexOf("\r\n\r\n")(buffer);
          while (Option.isSome(headerEnd)) {
            buffer = Str.slice(headerEnd.value + 4)(buffer);
            requestOnConnection++;
            onRequest(socket, { connection, requestOnConnection });
            headerEnd = Str.indexOf("\r\n\r\n")(buffer);
          }
        });
        socket.on("error", () => {});
      });
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        const port = typeof address === "object" && address !== null ? address.port : 0;
        resume(Effect.succeed({ server, sockets, port, getConnections: () => connections }));
      });
    }),
    ({ port, getConnections }) => use(`http://127.0.0.1:${port}/api2/json/test`, getConnections),
    ({ server, sockets }) =>
      Effect.callback<void>((resume) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resume(Effect.void));
      }),
  );

describe("proxmoxHttpClient", () => {
  test("sets Connection: close on every request and preserves already-adapted clients", () =>
    Effect.gen(function* () {
      const seen: Array<{ readonly method: string; readonly connection: string | undefined }> = [];
      const base = HttpClient.make((request) => {
        seen.push({ method: request.method, connection: request.headers["connection"] });
        const response = okResponse(request);
        return Effect.succeed(response);
      });

      const client = base.pipe(proxmoxHttpClient());
      expect(client.pipe(proxmoxHttpClient())).toBe(client);

      const custom = base.pipe(proxmoxHttpClient({ getTimeout: "50 millis" }));
      expect(custom.pipe(proxmoxHttpClient())).toBe(custom);

      yield* client.execute(HttpClientRequest.get("https://pve.invalid/api2/json/version"));
      yield* client.execute(HttpClientRequest.post("https://pve.invalid/api2/json/nodes/pve/lxc"));
      yield* client.execute(
        HttpClientRequest.put("https://pve.invalid/api2/json/nodes/pve/lxc/200/config"),
      );
      yield* client.execute(
        HttpClientRequest.delete("https://pve.invalid/api2/json/nodes/pve/lxc/200"),
      );

      expect(seen).toEqual([
        { method: "GET", connection: "close" },
        { method: "POST", connection: "close" },
        { method: "PUT", connection: "close" },
        { method: "DELETE", connection: "close" },
      ]);
    }).pipe(Effect.runPromise));

  test("handles 204 No Content responses cleanly", () =>
    Effect.gen(function* () {
      const base = HttpClient.make((request) => {
        const response = HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }));
        return Effect.succeed(response);
      });

      const client = base.pipe(proxmoxHttpClient());
      const response = yield* client.execute(
        HttpClientRequest.get("https://pve.invalid/api2/json/version"),
      );
      const text = yield* response.text;
      expect(response.status).toBe(204);
      expect(text).toBe("");
    }).pipe(Effect.runPromise));

  test("propagates TransportError without retrying on GET, POST, PUT, and DELETE", () => {
    const requests = [
      HttpClientRequest.get("https://pve.invalid/api2/json/nodes/pve/lxc/208/config"),
      HttpClientRequest.post("https://pve.invalid/api2/json/nodes/pve/lxc"),
      HttpClientRequest.put("https://pve.invalid/api2/json/nodes/pve/lxc/200/config"),
      HttpClientRequest.delete("https://pve.invalid/api2/json/nodes/pve/lxc/200"),
    ];

    return Effect.forEach(
      requests,
      (req) =>
        Effect.gen(function* () {
          let attempts = 0;
          const base = HttpClient.make((request) => {
            attempts++;
            const error = transportError(request);
            return Effect.fail(error);
          });
          const client = base.pipe(proxmoxHttpClient());
          const error = yield* client.execute(req).pipe(Effect.flip);
          expect(attempts).toBe(1);
          expect(Predicate.isTagged("TransportError")(error.reason)).toBe(true);
        }),
      { concurrency: 1 },
    ).pipe(Effect.runPromise);
  });

  test("bounds stalled GET with getTimeout and interrupts the hung call without retrying", () =>
    Effect.gen(function* () {
      let attempts = 0;
      let interrupted = 0;
      const base = HttpClient.make(() => {
        attempts++;
        return Effect.never.pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              interrupted++;
            }),
          ),
        );
      });

      const client = base.pipe(proxmoxHttpClient({ getTimeout: "40 millis" }));
      const error = yield* client
        .execute(HttpClientRequest.get("https://pve.invalid/api2/json/nodes/pve/tasks/1/status"))
        .pipe(Effect.flip);
      expect(attempts).toBe(1);
      expect(interrupted).toBe(1);
      expect(Predicate.isTagged("TransportError")(error.reason)).toBe(true);
      expect(error.message).toContain("request timed out");
    }).pipe(Effect.runPromise));

  test("bounds stalled POST with writeTimeout and interrupts the hung call without retrying", () =>
    Effect.gen(function* () {
      let attempts = 0;
      let interrupted = 0;
      const base = HttpClient.make(() => {
        attempts++;
        return Effect.never.pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              interrupted++;
            }),
          ),
        );
      });

      const client = base.pipe(proxmoxHttpClient({ writeTimeout: "40 millis" }));
      const error = yield* client
        .execute(
          HttpClientRequest.post("https://pve.invalid/api2/json/nodes/pve/lxc/200/status/shutdown"),
        )
        .pipe(Effect.flip);
      expect(attempts).toBe(1);
      expect(interrupted).toBe(1);
      expect(Predicate.isTagged("TransportError")(error.reason)).toBe(true);
      expect(error.message).toContain("request timed out");
    }).pipe(Effect.runPromise));

  test("bounds stalled partial response bodies on GET and POST without retrying", () =>
    withLoopbackServer(
      (socket) => {
        socket.write(
          'HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{"data":',
        );
      },
      (url, getConnections) =>
        Effect.gen(function* () {
          const rawHttp = yield* HttpClient.HttpClient;
          const client = rawHttp.pipe(
            proxmoxHttpClient({ getTimeout: "60 millis", writeTimeout: "60 millis" }),
          );

          const getError = yield* client.execute(HttpClientRequest.get(url)).pipe(Effect.flip);
          expect(Predicate.isTagged("TransportError")(getError.reason)).toBe(true);
          expect(getError.message).toContain("request timed out");
          expect(getConnections()).toBe(1);

          const postError = yield* client.execute(HttpClientRequest.post(url)).pipe(Effect.flip);
          expect(Predicate.isTagged("TransportError")(postError.reason)).toBe(true);
          expect(postError.message).toContain("request timed out");
          expect(getConnections()).toBe(2);
        }),
    ).pipe(Effect.provide(FetchHttpClient.layer), Effect.runPromise));

  test("preserves 403 as ProxmoxForbidden in both LiveNode and Access.call when the body stalls", () =>
    withLoopbackServer(
      (socket) => {
        socket.write(
          'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{"data":',
        );
      },
      (url, getConnections) =>
        Effect.gen(function* () {
          const rawHttp = yield* HttpClient.HttpClient;
          const client = rawHttp.pipe(proxmoxHttpClient({ getTimeout: "60 millis" }));
          const origin = new URL(url).origin;
          const credentials = Effect.succeed({
            endpoint: `${origin}/api2/json`,
            tokenId: Redacted.make("root@pam!test"),
            tokenSecret: Redacted.make("secret"),
          });

          // LiveNode call path
          const node = yield* Layer.build(LiveNode).pipe(
            Effect.map((ctx) => Context.get(ctx, ProxmoxNode)),
            Effect.provideService(HttpClient.HttpClient, client),
            Effect.provideService(Proxmox.Credentials, credentials),
          );
          const liveError = yield* node
            .config({ node: "pve", vmid: 208 }, { current: false })
            .pipe(Effect.flip);
          expect(liveError).toBeInstanceOf(ProxmoxForbidden);
          expect(liveError.reason).toContain("response body timed out");
          expect(getConnections()).toBe(1);

          // Access.call path
          const accessError = yield* Access.call(
            ProxmoxAccess.getAccessPermissions({ path: "/vms/208" }),
            "reading permissions",
          ).pipe(
            Effect.provideService(HttpClient.HttpClient, client),
            Effect.provideService(Proxmox.Credentials, credentials),
            Effect.flip,
          );
          expect(accessError).toBeInstanceOf(ProxmoxForbidden);
          expect(accessError.reason).toContain("response body timed out");
          expect(getConnections()).toBe(2);
        }),
    ).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer), Effect.runPromise));

  test("prevents stale keep-alive reuse on POST against a server that drops reused sockets", () =>
    withLoopbackServer(
      (socket, { requestOnConnection }) => {
        if (requestOnConnection === 1) {
          socket.write("HTTP/1.1 200 OK\r\nConnection: Keep-Alive\r\nContent-Length: 2\r\n\r\nok");
        } else {
          // Simulate pveproxy closing a keep-alive connection right as a reused POST arrives.
          socket.destroy();
        }
      },
      (url, getConnections) =>
        Effect.gen(function* () {
          const rawHttp = yield* HttpClient.HttpClient;
          const client = rawHttp.pipe(proxmoxHttpClient());
          const first = yield* client.execute(HttpClientRequest.get(url));
          const firstBody = yield* first.text;
          const second = yield* client.execute(HttpClientRequest.post(url));
          const secondBody = yield* second.text;
          expect({ firstBody, secondBody, connections: getConnections() }).toEqual({
            firstBody: "ok",
            secondBody: "ok",
            connections: 2,
          });
        }),
    ).pipe(Effect.provide(FetchHttpClient.layer), Effect.runPromise));
});
