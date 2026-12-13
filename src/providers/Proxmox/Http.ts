import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Schema from "effect/Schema";

export interface ProxmoxHttpOptions {
  /** Per-request deadline for read-only `GET` requests (default: 15 s). */
  readonly getTimeout?: Duration.Input;
  /** Per-request deadline for mutating requests (`POST`, `PUT`, `DELETE`, etc.; default: 45 s). */
  readonly writeTimeout?: Duration.Input;
}

const adapted = new WeakSet<HttpClient.HttpClient>();

const errorEnvelopeJson = Schema.fromJsonString(
  Schema.Struct({ data: Schema.Null, message: Schema.String }),
);

/**
 * Adapts an `HttpClient` for Proxmox VE's `pveproxy`:
 * - Sends `Connection: close` so the client never pools idle sockets past `pveproxy`'s 5 s `AnyEvent::Handle`
 *   timeout (Bun's `fetch` pools for 5 minutes and does not retry `POST` on `ECONNRESET`).
 * - Consumes and caches the response body within each request's deadline so a stalled socket (before headers or
 *   mid-body) fails promptly instead of hanging until Bun's 5-minute idle timeout.
 */
export const proxmoxHttpClient =
  (options?: ProxmoxHttpOptions) =>
  (client: HttpClient.HttpClient): HttpClient.HttpClient => {
    if (options === undefined && adapted.has(client)) return client;
    const getTimeout = Duration.fromInputUnsafe(options?.getTimeout ?? "15 seconds");
    const writeTimeout = Duration.fromInputUnsafe(options?.writeTimeout ?? "45 seconds");

    const wrapped = client.pipe(
      HttpClient.mapRequest(HttpClientRequest.setHeader("connection", "close")),
      HttpClient.transform((effect, request) => {
        const timeout = request.method === "GET" ? getTimeout : writeTimeout;
        return Effect.suspend(() => {
          let errorResponse: HttpClientResponse.HttpClientResponse | undefined;
          return effect.pipe(
            // Buffer the small JSON response inside the request deadline so a stalled body read cannot hang past it.
            Effect.tap((response) => {
              if (response.status >= 400) errorResponse = response;
              return response.arrayBuffer;
            }),
            Effect.timeoutOrElse({
              duration: timeout,
              orElse: () => {
                if (errorResponse !== undefined) {
                  // Preserve HTTP error statuses (e.g. 403 -> Forbidden -> ProxmoxForbidden) when the body stalls.
                  const { status } = errorResponse;
                  return Schema.encodeEffect(errorEnvelopeJson)({
                    data: null,
                    message: `response body timed out after ${Duration.format(timeout)}`,
                  }).pipe(
                    Effect.orDie,
                    Effect.map((body) =>
                      HttpClientResponse.fromWeb(
                        request,
                        new Response(body, {
                          status,
                          headers: { "content-type": "application/json" },
                        }),
                      ),
                    ),
                  );
                }
                return Effect.fail(
                  new HttpClientError.HttpClientError({
                    reason: new HttpClientError.TransportError({
                      request,
                      description: `request timed out after ${Duration.format(timeout)}`,
                    }),
                  }),
                );
              },
            }),
          );
        });
      }),
    );
    adapted.add(wrapped);
    return wrapped;
  };
