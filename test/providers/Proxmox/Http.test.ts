import { describe, expect, test } from "bun:test";
import * as net from "node:net";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Str from "effect/String";
import { proxmoxHttpClient, startedNothing } from "../../../src/providers/Proxmox/Http.ts";

const okResponse = (request: HttpClientRequest.HttpClientRequest, body = '{"data":"ok"}') =>
  HttpClientResponse.fromWeb(
    request,
    new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
  );

const errorResponse = (
  request: HttpClientRequest.HttpClientRequest,
  message: string,
  status = 500,
) =>
  HttpClientResponse.fromWeb(
    request,
    new Response(`{"message":"${message}\\n","data":null}`, {
      status,
      headers: { "content-type": "application/json" },
    }),
  );

const eintr = "failed to read from command socket: Interrupted system call";
const noUpid = "got no worker upid - start worker failed";
const api = "https://pve.invalid/api2/json/nodes/pve";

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
  test("sets Connection: close on every request", () =>
    Effect.gen(function* () {
      const seen: Array<{ readonly method: string; readonly connection: string | undefined }> = [];
      const base = HttpClient.make((request) => {
        seen.push({ method: request.method, connection: request.headers["connection"] });
        const response = okResponse(request);
        return Effect.succeed(response);
      });

      const client = base.pipe(proxmoxHttpClient());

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

  test("repeats only requests Proxmox VE started nothing for", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<
        readonly [HttpClientRequest.HttpClientRequest, string, number, boolean]
      > = [
        [HttpClientRequest.get(`${api}/lxc/300/status/current`), eintr, 500, true],
        [HttpClientRequest.put(`${api}/lxc/300/config`), eintr, 500, false],
        [HttpClientRequest.delete(`${api}/lxc/300?purge=1`), noUpid, 500, true],
        [HttpClientRequest.put(`${api}/lxc/300/resize`), noUpid, 500, true],
        [HttpClientRequest.post(`${api}/lxc/300/status/start`), noUpid, 500, true],
        [HttpClientRequest.post(`${api}/lxc/300/status/shutdown`), noUpid, 500, true],
        [HttpClientRequest.post(`${api}/lxc/300/status/reboot`), noUpid, 500, true],
        [HttpClientRequest.post(`${api}/lxc`), noUpid, 500, false],
        [HttpClientRequest.post(`${api}/lxc/300/status/start`), noUpid, 400, false],
        [
          HttpClientRequest.get(`${api}/lxc/300/status/current`),
          "CT 300 does not exist",
          500,
          false,
        ],
      ];
      for (const [request, message, status, expected] of cases) {
        const repeated = yield* startedNothing(errorResponse(request, message, status));
        expect({ url: request.url, message, status, repeated }).toEqual({
          url: request.url,
          message,
          status,
          repeated: expected,
        });
      }
    }).pipe(Effect.runPromise));

  test("sends such a request again and returns the next answer", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const base = HttpClient.make((request) => {
        attempts++;
        return Effect.succeed(
          attempts === 1 ? errorResponse(request, noUpid) : okResponse(request),
        );
      });
      const response = yield* base
        .pipe(proxmoxHttpClient())
        .execute(HttpClientRequest.delete(`${api}/lxc/300`));
      expect({ attempts, status: response.status }).toEqual({ attempts: 2, status: 200 });
    }).pipe(Effect.runPromise));
});
