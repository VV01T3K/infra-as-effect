// A small typed client for OpenBao's HTTP API (docs/plan.md, "Design": OpenBao has no Distilled client). It sends
// a token from the `Credentials` the stack provides and turns every answer into a typed result: 403 is always
// `OpenBaoForbidden`, and only answers that mean "nothing there" are `OpenBaoNotFound`.
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import {
  type OpenBaoError,
  OpenBaoForbidden,
  OpenBaoNotFound,
  OpenBaoRequestFailed,
  OpenBaoUnexpectedResponse,
} from "./Errors.ts";

export interface Connection {
  /** OpenBao's address, as `https://<host>:8200` (`http://` only for a dev server). */
  readonly address: string;
  /**
   * The token every call sends: a scoped login's, never a root token kept around (docs/plan.md, "Open questions").
   * It is never written to state.
   */
  readonly token: Redacted.Redacted;
}

/** The connection the next call uses. An effect, so a stack can log in, renew or switch tokens between calls. */
export class Credentials extends Context.Service<Credentials, Effect.Effect<Connection>>()(
  "infra-as-effect/OpenBao/Client/Credentials",
) {}

export type Method = "GET" | "POST" | "PUT" | "DELETE";

/** A JSON object as OpenBao sends it. */
export type Json = Readonly<Record<string, unknown>>;

/**
 * 400s that mean "nothing there", the only ones that do: a mount table has no 404 for a path that holds nothing.
 * Each names the path, so another path's or another reason's 400 never reads as missing.
 */
const missingMessages = (path: string): ReadonlyArray<string> => {
  const mount = Str.replace(/^sys\/(?:mounts|auth)\//, "")(path);
  return [`No secret engine mount at ${mount}/`, `No auth engine at ${mount}/`];
};

const ErrorBody = Schema.Struct({ errors: Schema.Array(Schema.String).pipe(Schema.optional) });
const decodeErrors = Schema.decodeUnknownOption(ErrorBody);
const parseJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export class OpenBaoClient extends Context.Service<
  OpenBaoClient,
  {
    /**
     * Calls `path` (below `/v1/`) and returns the response's JSON, or `undefined` for an empty one (204). `operation`
     * names the call in errors, e.g. `reading policy deploy`.
     */
    readonly request: (options: {
      readonly method: Method;
      readonly path: string;
      readonly operation: string;
      readonly body?: Json;
    }) => Effect.Effect<Json | undefined, OpenBaoError>;
    /** Reads `path` and decodes its `data` with `schema`; `undefined` if nothing is there. */
    readonly read: <S extends Schema.Decoder<unknown>>(
      path: string,
      operation: string,
      schema: S,
    ) => Effect.Effect<
      S["Type"] | undefined,
      OpenBaoForbidden | OpenBaoRequestFailed | OpenBaoUnexpectedResponse
    >;
    /** Lists the keys below `path`; empty if there are none. */
    readonly list: (
      path: string,
      operation: string,
    ) => Effect.Effect<
      ReadonlyArray<string>,
      OpenBaoForbidden | OpenBaoRequestFailed | OpenBaoUnexpectedResponse
    >;
    /** Writes `body` to `path`; returns the response's `data`, if any. */
    readonly write: (
      path: string,
      operation: string,
      body: Json,
      method?: "POST" | "PUT",
    ) => Effect.Effect<unknown, OpenBaoError>;
    /** Deletes `path`. OpenBao answers a delete of nothing as done. */
    readonly remove: (path: string, operation: string) => Effect.Effect<void, OpenBaoError>;
  }
>()("infra-as-effect/OpenBao/Client/OpenBaoClient") {
  static readonly make = Effect.gen(function* () {
    const credentials = yield* Credentials;
    const http = yield* HttpClient.HttpClient;

    const request = Effect.fnUntraced(function* (options: {
      readonly method: Method;
      readonly path: string;
      readonly operation: string;
      readonly body?: Json;
    }) {
      const { method, path, operation } = options;
      const connection = yield* credentials;
      const url = `${Str.replace(/\/+$/, "")(connection.address)}/v1/${path}`;
      const base = HttpClientRequest.make(method)(url).pipe(
        HttpClientRequest.setHeader("X-Vault-Token", Redacted.value(connection.token)),
        HttpClientRequest.acceptJson,
      );
      const failed = (reason: string, status?: number) =>
        OpenBaoRequestFailed.make({
          operation,
          path,
          reason,
          ...(status === undefined ? {} : { status }),
        });
      const req =
        options.body === undefined
          ? base
          : yield* HttpClientRequest.bodyJson(base, options.body).pipe(
              Effect.mapError((cause) => failed(`could not encode the request: ${cause.message}`)),
            );
      const response = yield* http
        .execute(req)
        .pipe(Effect.mapError((cause) => failed(`no answer: ${cause.message}`)));
      const status = response.status;
      // Before the body: a refusal is typed whatever the body is (a proxy's HTML page, nothing).
      if (status === 403) return yield* OpenBaoForbidden.make({ operation, path });
      const text = yield* response.text.pipe(
        Effect.mapError((cause) => failed(`could not read the answer: ${cause.message}`)),
      );
      const json: unknown = Str.isEmpty(Str.trim(text))
        ? undefined
        : yield* parseJson(text).pipe(
            Effect.mapError(() =>
              OpenBaoUnexpectedResponse.make({
                operation,
                path,
                reason: `not JSON (HTTP ${response.status}): ${Str.slice(0, 200)(text)}`,
              }),
            ),
          );
      if (status >= 200 && status < 300) {
        if (json === undefined) return undefined;
        if (!Predicate.isObject(json) || Arr.isArray(json)) {
          return yield* OpenBaoUnexpectedResponse.make({
            operation,
            path,
            reason: "not a JSON object",
          });
        }
        return json;
      }
      const answered = decodeErrors(json).pipe(
        Option.flatMap((decoded) => Option.fromUndefinedOr(decoded.errors)),
      );
      // Missing only when OpenBao says so: a 404 from something in between (a proxy, a wrong address) is a failure.
      if (status === 404 && Option.isSome(answered)) {
        return yield* OpenBaoNotFound.make({ operation, path });
      }
      const errors = Option.getOrElse(answered, (): ReadonlyArray<string> => []);
      if (
        status === 400 &&
        errors.length === 1 &&
        Arr.contains(missingMessages(path), errors[0] ?? "")
      ) {
        return yield* OpenBaoNotFound.make({ operation, path });
      }
      return yield* failed(
        errors.length === 0 ? Str.slice(0, 200)(text) : Arr.join(errors, "; "),
        status,
      );
    });

    const dataOf = Effect.fnUntraced(function* <S extends Schema.Decoder<unknown>>(
      json: Json | undefined,
      path: string,
      operation: string,
      schema: S,
    ) {
      return yield* Schema.decodeUnknownEffect(schema)(json?.["data"]).pipe(
        Effect.mapError((cause) =>
          OpenBaoUnexpectedResponse.make({ operation, path, reason: cause.message }),
        ),
      );
    });

    const read = <S extends Schema.Decoder<unknown>>(path: string, operation: string, schema: S) =>
      request({ method: "GET", path, operation }).pipe(
        Effect.flatMap((json) => dataOf(json, path, operation, schema)),
        Effect.catchTag("OpenBaoNotFound", () => Effect.undefined),
      );

    const Keys = Schema.Struct({ keys: Schema.Array(Schema.String) });
    const list = (path: string, operation: string) =>
      read(`${path}?list=true`, operation, Keys).pipe(Effect.map((data) => data?.keys ?? []));

    const write = (path: string, operation: string, body: Json, method?: "POST" | "PUT") =>
      request({ method: method ?? "POST", path, operation, body }).pipe(
        Effect.map((json) => json?.["data"]),
      );

    const remove = (path: string, operation: string) =>
      request({ method: "DELETE", path, operation }).pipe(Effect.asVoid);

    return OpenBaoClient.of({ request, read, list, write, remove });
  });

  /** The client, calling with the stack's `Credentials` through its `HttpClient`. */
  static readonly layer = Layer.effect(OpenBaoClient, OpenBaoClient.make);
}
