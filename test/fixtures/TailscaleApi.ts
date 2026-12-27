// A stand-in for the two calls of Tailscale's API that make an auth key, on this computer, where the deploys run.
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { Connection } from "../../src/providers/Tailscale/index.ts";

const clientSecret = "tskey-client-stage-secret";

/** The one kind of key it makes: for one login, soon, of a node that stays and waits for nobody. */
const Asked = Schema.fromJsonString(
  Schema.Struct({
    expirySeconds: Schema.Literal(600),
    capabilities: Schema.Struct({
      devices: Schema.Struct({
        create: Schema.Struct({
          reusable: Schema.Literal(false),
          ephemeral: Schema.Literal(false),
          preauthorized: Schema.Literal(true),
          tags: Schema.Tuple([Schema.String]),
        }),
      }),
    }),
  }),
);

/** Serves it until the scope ends. `makeKey` makes the key for a tag, in the control plane the nodes log in to. */
export const serve = <E, R>(makeKey: (tag: string) => Effect.Effect<string, E, R>) =>
  Effect.gen(function* () {
    const services = yield* Effect.context<R>();
    const answer = Effect.fnUntraced(function* (request: Request) {
      const { pathname } = new URL(request.url);
      const body = yield* Effect.promise(() => request.text());
      if (pathname === "/api/v2/oauth/token") {
        return new URLSearchParams(body).get("client_secret") === clientSecret
          ? Response.json({ access_token: "stage-token", expires_in: 3600 })
          : new Response(undefined, { status: 401 });
      }
      if (
        pathname !== "/api/v2/tailnet/-/keys" ||
        request.headers.get("authorization") !== "Bearer stage-token"
      ) {
        return new Response(undefined, { status: 403 });
      }
      const asked = yield* Schema.decodeEffect(Asked)(body);
      const key = yield* makeKey(asked.capabilities.devices.create.tags[0]);
      return Response.json({ id: "stage", key });
    });
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          fetch: (request) =>
            Effect.runPromiseWith(services)(
              answer(request).pipe(
                Effect.catchCause((cause) =>
                  Effect.succeed(Response.json({ message: Cause.pretty(cause) }, { status: 400 })),
                ),
              ),
            ),
        }),
      ),
      (running) => Effect.promise(() => running.stop(true)),
    );
    const connection: Connection = {
      clientSecret: Redacted.make(clientSecret),
      apiBaseUrl: `http://127.0.0.1:${server.port}/api/v2`,
    };
    return connection;
  });
