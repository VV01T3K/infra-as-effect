// `bao server -dev` in a container on an internal network: the real API, in memory. No root token outlives `make`:
// it writes the deploy policy and makes the tokens, then is revoked.
import * as Docker from "@alchemy.run/docker";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Hash from "effect/Hash";
import type * as HttpClient from "effect/http/HttpClient";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Process from "../../src/lib/Process.ts";
import { OpenBaoClient } from "../../src/providers/OpenBao/Client.ts";
import { Credentials } from "../../src/providers/OpenBao/Credentials.ts";
import { deployPolicy } from "../../src/providers/OpenBao/Providers.ts";
import { openBaoImage } from "../../src/Secrets/OpenBao.ts";
import { addressOn, eventually, hex, imageRef } from "./Docker.ts";
import * as FixtureStack from "./Stack.ts";

export class OpenBaoStageError extends Schema.TaggedError<
  OpenBaoStageError,
  { readonly brand: unique symbol }
>()("OpenBaoStageError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** The version the lab runs, pinned by digest. */
export const image = imageRef(openBaoImage);

export interface OpenBaoStage {
  /** The container's name, unique to the stage. */
  readonly name: string;
  /** The Docker network the server is on. */
  readonly network: string;
  /** The server's API, as `http://<address>:8200`. */
  readonly address: string;
  /** A token with `deployPolicy`, for the provider. It expires with the stage, at the latest in two hours. */
  readonly deployToken: Redacted.Redacted;
  /** A token with OpenBao's `default` policy only: it may read nothing the provider manages. */
  readonly limitedToken: Redacted.Redacted;
  /** A token that may read the secrets `make` was given (`kv/data/*`), as a stack reads a component's secrets. */
  readonly readerToken: Redacted.Redacted;
}

export interface OpenBaoStageOptions {
  /** The fixture stack's name (test/fixtures/Stack.ts): stages that may run at once need names of their own. */
  readonly name: string;
  /**
   * Secrets to put in a kv-v2 engine at `kv` before the root token goes: by path in the engine (`services/backups`),
   * each its values by key. Without them, no engine is enabled.
   */
  readonly secrets?: Readonly<Record<string, Readonly<Record<string, Redacted.Redacted>>>>;
}

const Token = Schema.Struct({ auth: Schema.Struct({ client_token: Schema.String }) });

/**
 * Starts an OpenBao dev server as the fixture stack `options.name` and returns it with a deploy token and a limited
 * one. Closing the scope removes it; after a killed run, the next run of the same name does.
 */
export const make = Effect.fn("OpenBao.make")(
  function* (options: OpenBaoStageOptions) {
    const http = yield* Effect.context<HttpClient.HttpClient>();
    const prefix = `iae-bao-${yield* FixtureStack.worktree}-${hex(Hash.string(options.name))}`;
    const network = prefix;
    const name = `${prefix}-server`;
    const stack = yield* FixtureStack.make(`openbao-${options.name}`, Docker.providers());
    yield* stack.deployOnSubnet((subnet) =>
      Effect.gen(function* () {
        const bridge = yield* Docker.Network("network", {
          name: network,
          internal: true,
          ipam: { config: [{ subnet }] },
        });
        return yield* Docker.Container("server", {
          name,
          image,
          networks: [{ name: bridge.name }],
          dnsSearch: ["."],
          // The dev server prints its root token: nothing records the output.
          logDriver: "none",
          // The token arrives in memory, after the start: not in Docker's configuration, the server's arguments or a
          // file on disk. The server reads and deletes it, and writes it nowhere (-dev-no-store-token).
          tmpfs: [{ path: "/handoff", mode: 0o1777 }],
          entrypoint: "sh",
          command: [
            "-c",
            Arr.join(
              [
                "until [ -s /handoff/token ]; do sleep 0.1; done",
                "read -r BAO_DEV_ROOT_TOKEN_ID < /handoff/token",
                "rm /handoff/token",
                "export BAO_DEV_ROOT_TOKEN_ID",
                "exec bao server -dev -dev-listen-address=0.0.0.0:8200 -dev-no-store-token",
              ],
              "; ",
            ),
          ],
          stopTimeout: 0,
          start: true,
        });
      }),
    );

    const rootToken = Redacted.make(Bun.randomUUIDv7());
    yield* Process.run(
      "docker",
      [
        "exec",
        "--interactive",
        name,
        "sh",
        "-c",
        "cat > /handoff/new && mv /handoff/new /handoff/token",
      ],
      { stdin: Redacted.value(rootToken) },
    );
    const ip = yield* addressOn(name, network);
    const address = `http://${ip}:8200`;

    const setup = Effect.gen(function* () {
      const bao = yield* OpenBaoClient.make.pipe(
        Effect.provideService(Credentials, Effect.succeed({ address, token: rootToken })),
        Effect.provideContext(http),
      );
      // Up: the token answers.
      yield* eventually(
        bao.request({
          method: "GET",
          path: "auth/token/lookup-self",
          operation: "waiting for the server",
        }),
        { container: name },
      );
      yield* bao.write(
        "sys/policies/acl/deploy",
        "writing the deploy policy",
        { policy: deployPolicy },
        "PUT",
      );
      // Orphans: the root token's children would go with it.
      const makeToken = (policies: ReadonlyArray<string>) =>
        bao
          .request({
            method: "POST",
            path: "auth/token/create-orphan",
            operation: `making a token with ${Arr.join(policies, ", ")}`,
            body: { policies, ttl: "2h" },
          })
          .pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Token)),
            Effect.map((token) => Redacted.make(token.auth.client_token)),
          );
      const secrets = Record.toEntries(options.secrets ?? {});
      if (Arr.isArrayNonEmpty(secrets)) {
        yield* bao.write("sys/mounts/kv", "enabling the kv engine", {
          type: "kv",
          options: { version: "2" },
        });
        yield* Effect.forEach(
          secrets,
          ([secret, values]) =>
            // For a moment after it is enabled, the engine answers that it is setting up its versioned storage.
            eventually(
              bao.write(`kv/data/${secret}`, `writing secret ${secret}`, {
                data: Record.map(values, Redacted.value),
              }),
              { every: "100 millis", container: name },
            ),
          { concurrency: 1 },
        );
      }
      yield* bao.write(
        "sys/policies/acl/secrets-reader",
        "writing the secrets reader's policy",
        { policy: `path "kv/data/*" { capabilities = ["read"] }\n` },
        "PUT",
      );
      const deployToken = yield* makeToken(["deploy"]);
      const limitedToken = yield* makeToken(["default"]);
      const readerToken = yield* makeToken(["secrets-reader"]);
      yield* bao.request({
        method: "POST",
        path: "auth/token/revoke-self",
        operation: "revoking the root token",
      });
      return { deployToken, limitedToken, readerToken };
    });
    const tokens = yield* setup;

    const stage: OpenBaoStage = { name, network, address, ...tokens };
    return stage;
  },
  (effect, _options: OpenBaoStageOptions) =>
    Effect.mapError(effect, (cause) =>
      Schema.is(OpenBaoStageError)(cause)
        ? cause
        : OpenBaoStageError.make({ message: `OpenBao stage: ${cause.message}`, cause }),
    ),
);
