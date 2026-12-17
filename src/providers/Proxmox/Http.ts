import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

export interface ProxmoxHttpOptions {
  /** Per-request deadline for read-only `GET` requests (default: 15 s). */
  readonly getTimeout?: Duration.Input;
  /** Per-request deadline for mutating requests (`POST`, `PUT`, `DELETE`, etc.; default: 45 s). */
  readonly writeTimeout?: Duration.Input;
}

/** pveproxy's error body. */
const decodeError = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ message: Schema.String })),
);

/**
 * Proxmox VE errors raised before the request's work began, each with the requests it is known safe to repeat on.
 * Creating a guest is left out: it reserves the VMID before it forks its task.
 */
const notStarted: ReadonlyArray<{
  readonly message: string;
  readonly request: (method: string, path: string) => boolean;
}> = [
  // pve-container's Command.pm:95 recv dies on EINTR; a read (status/current) has changed nothing.
  {
    message: "failed to read from command socket: Interrupted system call",
    request: (method) => method === "GET",
  },
  // pve-common's fork_worker read of the worker's UPID failed on EINTR; it killed the worker before its task ran.
  {
    message: "got no worker upid - start worker failed",
    request: (method, path) =>
      (method === "DELETE" && /\/nodes\/[^/]+\/lxc\/\d+$/.test(path)) ||
      (method === "PUT" && /\/nodes\/[^/]+\/lxc\/\d+\/resize$/.test(path)) ||
      (method === "POST" &&
        /\/nodes\/[^/]+\/lxc\/\d+\/status\/(?:start|shutdown|reboot)$/.test(path)),
  },
];

/** Whether `response` says Proxmox VE started nothing for its request, so sending it again can't run anything twice. */
export const startedNothing = (
  response: HttpClientResponse.HttpClientResponse,
): Effect.Effect<boolean, HttpClientError.HttpClientError> =>
  response.status !== 500
    ? Effect.succeed(false)
    : Effect.map(response.text, (text) => {
        const { method, url } = response.request;
        const path = new URL(url).pathname;
        return Option.match(decodeError(text), {
          onNone: () => false,
          onSome: ({ message }) =>
            Arr.some(
              notStarted,
              (error) => error.message === Str.trim(message) && error.request(method, path),
            ),
        });
      });

/**
 * Adapts an `HttpClient` for Proxmox VE's `pveproxy`:
 * - Sends `Connection: close` so the client never pools idle sockets past `pveproxy`'s 5 s `AnyEvent::Handle`
 *   timeout (Bun's `fetch` pools for 5 minutes and does not retry `POST` on `ECONNRESET`).
 * - Consumes the response body within each request's deadline, so a stalled socket (before headers or mid-body)
 *   fails promptly instead of hanging until Bun's 5-minute idle timeout.
 * - Sends a request again, up to twice and 1 s apart, when Proxmox VE answers an error raised before its work began.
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
          Effect.repeat({
            while: startedNothing,
            schedule: Schedule.spaced("1 second"),
            times: 2,
          }),
        );
      }),
    );
  };
