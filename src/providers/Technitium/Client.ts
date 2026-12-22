import * as Technitium from "@distilled.cloud/technitium";
import * as User from "@distilled.cloud/technitium/user";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Str from "effect/String";
import { Credentials } from "./Credentials.ts";
import { NodeUnreachable, TechnitiumForbidden, TechnitiumRequestFailed } from "./Errors.ts";

export type NodeError = NodeUnreachable | TechnitiumForbidden | TechnitiumRequestFailed;

/** What a call to a node needs from the stack. */
export type Requirements = Credentials | HttpClient.HttpClient;

/** How long a call may take before the node counts as not answering. */
const defaultCallTimeout = Duration.seconds(30);

export interface ClientOptions {
  /** How long one HTTP call to a node may take before the node counts as unreachable. */
  readonly callTimeout: Duration.Duration;
}

/** The client's settings, read when a provider calls a node. Tests shorten the timeout; deploys keep the default. */
export const ClientOptions = Context.Reference<ClientOptions>(
  "infra-as-effect/Technitium/Client/ClientOptions",
  { defaultValue: () => ({ callTimeout: defaultCallTimeout }) },
);

type Call<A> = Effect.Effect<
  A,
  Technitium.TechnitiumOpError,
  Technitium.Credentials | HttpClient.HttpClient
>;

const reasonOf = (error: Error) => {
  const message = Str.trim(error.message);
  return message === "" ? error.name : message;
};

/**
 * Runs one call against `url` with `token`; its failure is one of this provider's errors. `refusal`: Technitium's
 * error answer means the call was refused (a login: Technitium answers a wrong password with its generic error).
 */
const callWith = <A>(
  url: string,
  token: Redacted.Redacted,
  operation: string,
  effect: Call<A>,
  timeout: Duration.Input = defaultCallTimeout,
  refusal = false,
): Effect.Effect<A, NodeError, HttpClient.HttpClient> => {
  const fields = (error: Error) => ({ url, operation, reason: reasonOf(error) });
  return effect.pipe(
    Effect.timeout(timeout),
    Effect.provideService(Technitium.Credentials, Effect.succeed({ apiToken: token, apiUrl: url })),
    Effect.catchTags({
      HttpClientError: (error) =>
        Effect.fail(
          error.reason instanceof HttpClientError.TransportError
            ? NodeUnreachable.make({
                url,
                operation,
                reason:
                  error.reason.cause instanceof Error
                    ? reasonOf(error.reason.cause)
                    : reasonOf(error),
              })
            : TechnitiumRequestFailed.make(fields(error)),
        ),
      TimeoutError: () =>
        Effect.fail(NodeUnreachable.make({ url, operation, reason: "no answer in time" })),
      Forbidden: (error) => Effect.fail(TechnitiumForbidden.make(fields(error))),
      Unauthorized: (error) => Effect.fail(TechnitiumForbidden.make(fields(error))),
      TwoFactorAuthRequired: (error) => Effect.fail(TechnitiumForbidden.make(fields(error))),
      TechnitiumError: (error) =>
        Effect.fail(
          refusal
            ? TechnitiumForbidden.make(fields(error))
            : TechnitiumRequestFailed.make(fields(error)),
        ),
    }),
    Effect.mapError((error) =>
      Schema.is(NodeUnreachable)(error) || Schema.is(TechnitiumForbidden)(error)
        ? error
        : TechnitiumRequestFailed.make(fields(error)),
    ),
  );
};

export interface Session {
  readonly url: string;
  /** Runs a call as the logged-in administrator. */
  readonly call: <A>(
    operation: string,
    effect: Call<A>,
    options?: { readonly timeout?: Duration.Input },
  ) => Effect.Effect<A, NodeError>;
}

const init = (ca: string): BunFetchRequestInit => ({ tls: { ca } });

/** Bun's fetch takes the CA to trust per request. */
const trusting =
  (ca: string | undefined) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    ca === undefined
      ? effect
      : Effect.provideService(effect, FetchHttpClient.RequestInit, init(ca));

/**
 * Logs in to the node at `url` for the enclosing scope, which logs out when it closes. A wrong password is
 * `TechnitiumForbidden`; a node that does not answer is `NodeUnreachable`. The URL must be HTTPS, or HTTP on a
 * loopback address: the session token travels in a header.
 */
export const session = Effect.fnUntraced(function* (url: string) {
  const login = yield* yield* Credentials;
  const tls = trusting(login.ca);
  const { callTimeout } = yield* ClientOptions;
  const context = yield* Effect.context<HttpClient.HttpClient>();
  const origin = yield* Technitium.normalizeApiUrl(url).pipe(
    Effect.mapError((error) =>
      TechnitiumRequestFailed.make({ url, operation: "logging in", reason: error.message }),
    ),
  );
  // The login call sends no token of its own; the protocol needs one in its header all the same.
  const loggedIn = yield* callWith(
    origin,
    Redacted.make("login"),
    "logging in",
    User.login({ user: login.username, pass: login.password }),
    callTimeout,
    true,
  ).pipe(tls);
  if (loggedIn.token === undefined) {
    return yield* TechnitiumRequestFailed.make({
      url,
      operation: "logging in",
      reason: "the answer has no session token",
    });
  }
  const token = loggedIn.token;
  yield* Effect.addFinalizer(() =>
    // A session a join ended (it replaces the node's users) or that expired is gone already: nothing is left to end.
    callWith(origin, token, "logging out", User.logout({}), callTimeout).pipe(
      tls,
      Effect.provideContext(context),
      Effect.ignore,
    ),
  );
  const result: Session = {
    url: origin,
    call: (operation, effect, options) =>
      callWith(origin, token, operation, effect, options?.timeout ?? callTimeout).pipe(
        tls,
        Effect.provideContext(context),
      ),
  };
  return result;
}) satisfies (url: string) => Effect.Effect<Session, NodeError, Requirements | Scope.Scope>;
