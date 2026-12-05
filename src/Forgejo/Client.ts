// Talking to one Forgejo: the login every resource names in its props, and calls whose failures become this
// provider's typed errors. Each session waits until Forgejo answers (its container may have just started) and checks
// that the login is a site administrator: Forgejo answers 404 for what a login may not see, so only an
// administrator's 404 means "not there".
import * as Forgejo from "@distilled.cloud/forgejo";
import * as User from "@distilled.cloud/forgejo/user";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Str from "effect/String";
import {
  type ForgejoError,
  ForgejoForbidden,
  ForgejoNotAdmin,
  ForgejoNotFound,
  ForgejoRequestFailed,
  ForgejoUnreachable,
} from "./Errors.ts";

/**
 * How the resources reach Forgejo and log in. It is a prop of every resource, so a resource waits for the Forgejo it
 * names, and the password reaches it from OpenBao through the deploy (sealed in state, like every `Redacted`).
 */
export interface Connection {
  /** Forgejo's address, its `ROOT_URL`: `https://<host>[:<port>]/`. */
  readonly url: string;
  /** A site administrator. Not an account with a second factor: Forgejo then refuses its password on the API. */
  readonly username: string;
  readonly password: Redacted.Redacted;
  /** PEM of the CA that signed Forgejo's certificate, when no system CA did. */
  readonly ca?: string | undefined;
}

/** A call of the Distilled client, as the resources make them: its errors are each service's own classes. */
export type Call<A, E extends Tagged = Tagged> = Effect.Effect<
  A,
  E,
  Forgejo.Credentials | HttpClient.HttpClient
>;

/** What every error of the Distilled client and of Effect's HTTP client has. */
interface Tagged {
  readonly _tag: string;
  readonly message: string;
  readonly name: string;
}

export interface Session {
  readonly url: string;
  /** Runs a call as the administrator; its failure is one of this provider's errors. */
  readonly call: <A, E extends Tagged>(
    operation: string,
    effect: Call<A, E>,
  ) => Effect.Effect<A, ForgejoError>;
  /** Like `call`, with `undefined` when Forgejo has nothing there. */
  readonly find: <A, E extends Tagged>(
    operation: string,
    effect: Call<A, E>,
  ) => Effect.Effect<A | undefined, ForgejoError>;
}

/** How long a new session waits for Forgejo to answer: a container just started migrates its database first. */
const readyWithin = "3 minutes";

const reasonOf = (error: Tagged) => {
  const message = Str.trim(error.message);
  return message === "" ? error.name : message;
};

const origin = (url: string) => Str.replace(/\/+$/, "")(url);

/**
 * Opens a session with Forgejo at `connection.url`: waits until it answers its health check, then checks that the
 * login is a site administrator (`ForgejoNotAdmin` otherwise; a wrong password is `ForgejoForbidden`).
 */
export const session = Effect.fnUntraced(function* (connection: Connection) {
  const base = yield* HttpClient.HttpClient;
  const url = origin(connection.url);
  const authorization = `Basic ${Base64.encode(`${connection.username}:${Redacted.value(connection.password)}`)}`;
  // Distilled sends Forgejo's `token` scheme; the administrator logs in with its password instead (basic auth).
  const http = HttpClient.mapRequest(
    base,
    HttpClientRequest.setHeader("authorization", authorization),
  );
  // Bun's fetch takes the CA to trust per request.
  const init: BunFetchRequestInit | undefined =
    connection.ca === undefined ? undefined : { tls: { ca: connection.ca } };
  const tls = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    init === undefined ? effect : Effect.provideService(effect, FetchHttpClient.RequestInit, init);
  const credentials = Effect.succeed({
    token: Redacted.make(""),
    apiBaseUrl: Forgejo.normalizeBaseUrl(url),
  });

  /** The provider's error for a failed call: by the status Distilled typed it with, or how the request failed. */
  const classify = (operation: string, error: Tagged): ForgejoError => {
    const fields = { url, operation, reason: reasonOf(error) };
    if (Predicate.isTagged(error, "NotFound")) return ForgejoNotFound.make({ url, operation });
    if (Predicate.isTagged(error, "Forbidden") || Predicate.isTagged(error, "Unauthorized")) {
      return ForgejoForbidden.make(fields);
    }
    if (Predicate.isTagged(error, "TimeoutError")) {
      return ForgejoUnreachable.make({ ...fields, reason: "no answer in time" });
    }
    return error instanceof HttpClientError.HttpClientError &&
      error.reason instanceof HttpClientError.TransportError
      ? ForgejoUnreachable.make(fields)
      : ForgejoRequestFailed.make(fields);
  };

  const call = <A, E extends Tagged>(
    operation: string,
    effect: Call<A, E>,
  ): Effect.Effect<A, ForgejoError> =>
    effect.pipe(
      Effect.provideService(Forgejo.Credentials, credentials),
      Effect.provideService(HttpClient.HttpClient, http),
      tls,
      Effect.timeout("60 seconds"),
      Effect.mapError((error) => classify(operation, error)),
    );

  const find = <A, E extends Tagged>(operation: string, effect: Call<A, E>) =>
    call(operation, effect).pipe(Effect.catchTag("ForgejoNotFound", () => Effect.undefined));

  // Up: the health check answers 200. Only waiting for it to start; once it answers, every failure is the caller's.
  yield* base.get(`${url}/api/healthz`).pipe(
    tls,
    Effect.timeout("10 seconds"),
    Effect.flatMap((response) =>
      response.status === 200
        ? Effect.void
        : Effect.fail(
            ForgejoUnreachable.make({
              url,
              operation: "waiting for Forgejo",
              reason: `its health check answered HTTP ${response.status}`,
            }),
          ),
    ),
    Effect.catchTags({
      HttpClientError: (error) =>
        Effect.fail(
          ForgejoUnreachable.make({
            url,
            operation: "waiting for Forgejo",
            reason: reasonOf(error),
          }),
        ),
      TimeoutError: () =>
        Effect.fail(
          ForgejoUnreachable.make({
            url,
            operation: "waiting for Forgejo",
            reason: "no answer in time",
          }),
        ),
    }),
    Effect.retry({
      schedule: Schedule.spaced("1 second").pipe(Schedule.upTo({ duration: readyWithin })),
    }),
  );

  const me = yield* call("reading the login", User.userGetCurrent({}));
  if (me.is_admin !== true) {
    return yield* ForgejoNotAdmin.make({ url, username: connection.username });
  }
  const result: Session = { url, call, find };
  return result;
});

/** Every page of a list call, `limit` at a time, until one comes back short. */
export const allPages = <A, E extends Tagged>(
  page: (options: { readonly page: number; readonly limit: number }) => Call<ReadonlyArray<A>, E>,
): Call<ReadonlyArray<A>, E> => {
  const limit = 50;
  const from = (number: number, found: ReadonlyArray<A>): Call<ReadonlyArray<A>, E> =>
    page({ page: number, limit }).pipe(
      Effect.flatMap((items) =>
        items.length < limit
          ? Effect.succeed([...found, ...items])
          : from(number + 1, [...found, ...items]),
      ),
    );
  return from(1, []);
};
