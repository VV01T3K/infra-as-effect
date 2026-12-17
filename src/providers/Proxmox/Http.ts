import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

export interface ProxmoxHttpOptions {
  /** Per-request deadline for read-only `GET` requests (default: 15 s). */
  readonly getTimeout?: Duration.Input;
  /** Per-request deadline for mutating requests (`POST`, `PUT`, `DELETE`, etc.; default: 45 s). */
  readonly writeTimeout?: Duration.Input;
}

/**
 * Adapts an `HttpClient` for Proxmox VE's `pveproxy`:
 * - Sends `Connection: close` so the client never pools idle sockets past `pveproxy`'s 5 s `AnyEvent::Handle`
 *   timeout (Bun's `fetch` pools for 5 minutes and does not retry `POST` on `ECONNRESET`).
 * - Consumes the response body within each request's deadline, so a stalled socket (before headers or mid-body)
 *   fails promptly instead of hanging until Bun's 5-minute idle timeout.
 */
export const proxmoxHttpClient =
  (options?: ProxmoxHttpOptions) =>
  (client: HttpClient.HttpClient): HttpClient.HttpClient => {
    const getTimeout = Duration.fromInputUnsafe(options?.getTimeout ?? "15 seconds");
    const writeTimeout = Duration.fromInputUnsafe(options?.writeTimeout ?? "45 seconds");
    return client.pipe(
      HttpClient.mapRequest(HttpClientRequest.setHeader("connection", "close")),
      HttpClient.transform((effect, request) => {
        const timeout = request.method === "GET" ? getTimeout : writeTimeout;
        return effect.pipe(
          // The small JSON body is read inside the deadline, so a stalled body read can't hang past it.
          Effect.tap((response) => response.arrayBuffer),
          Effect.timeoutOrElse({
            duration: timeout,
            orElse: () =>
              Effect.fail(
                new HttpClientError.HttpClientError({
                  reason: new HttpClientError.TransportError({
                    request,
                    description: `request timed out after ${Duration.format(timeout)}`,
                  }),
                }),
              ),
          }),
        );
      }),
    );
  };
