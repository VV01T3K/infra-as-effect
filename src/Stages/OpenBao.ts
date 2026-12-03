// OpenBao for local stages (docs/plan.md, "Providers": `bao server -dev` in a container). The OpenBao provider runs
// the same implementation against it as against the lab's: it is the real API, in memory.
//
// No root token outlives `make`: it is made up here, used once to write the deploy policy and make the tokens the
// stage hands out, and revoked. Nothing here reaches the lab: the server's network is internal, it searches no
// domain, and it publishes no port. This computer reaches it on the network's bridge.
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Hash from "effect/Hash";
import type * as HttpClient from "effect/http/HttpClient";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Str from "effect/String";
import { Credentials, OpenBaoClient } from "../OpenBao/Client.ts";
import { deployPolicy } from "../OpenBao/Providers.ts";
import * as Owner from "../Owner.ts";
import * as Process from "../Process.ts";

export class OpenBaoStageError extends Schema.TaggedError<
  OpenBaoStageError,
  { readonly brand: unique symbol }
>()("OpenBaoStageError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** The image infra-as-script runs (services/openbao/versions.yml), pinned by digest. */
export const image =
  "quay.io/openbao/openbao:2.7.3@sha256:ba4b133eb9586630024e71a617e66f37f29cc3534cdd46a6233e098ceded8dc9";

export interface OpenBaoStage {
  /** The container's name, unique to this run. */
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
  /**
   * Secrets to put in a kv-v2 engine at `kv` before the root token goes: by path in the engine (`services/backups`),
   * each its values by key. Without them, no engine is enabled.
   */
  readonly secrets?: Readonly<Record<string, Readonly<Record<string, Redacted.Redacted>>>>;
}

/** Every container and network of a run carries this label, with the run's prefix as value. */
const label = "infra-as-effect.openbao";

const hex = (n: number) => Str.padStart((n >>> 0).toString(16), 8, "0");

const docker = (args: ReadonlyArray<string>) =>
  Process.run("docker", args).pipe(Effect.map(Str.trim));

const Token = Schema.Struct({ auth: Schema.Struct({ client_token: Schema.String }) });

/**
 * Starts an OpenBao dev server on a network of its own and returns it with a deploy token and a limited one.
 * Closing the scope removes the server and its network, and with them everything it held; if the process is
 * killed first, the next run's stage removes them (`Owner.sweep`).
 */
export const make = Effect.fn("OpenBao.make")(
  function* (options: OpenBaoStageOptions = {}) {
    const path = yield* Path.Path;
    const http = yield* Effect.context<HttpClient.HttpClient>();
    const root = path.resolve(import.meta.dirname, "../..");
    const run = yield* Random.nextIntBetween(0, 0xffffffff);
    const prefix = `iae-bao-${hex(Hash.string(root))}-${hex(run)}`;
    const labels = [
      "--label",
      `${label}=${prefix}`,
      "--label",
      `${Owner.label}=${yield* Owner.labelValue}`,
    ];
    yield* Owner.sweep;

    // Released in reverse order whatever the caller's scope does: the server before its network.
    const outer = yield* Scope.Scope;
    const scope = yield* Scope.fork(outer, "sequential");
    const network = yield* Effect.acquireRelease(
      docker(["network", "create", "--internal", ...labels, prefix]).pipe(Effect.as(prefix)),
      (name) => docker(["network", "rm", name]).pipe(Effect.orDie),
    ).pipe(Scope.provide(scope));

    const rootToken = Redacted.make(Bun.randomUUIDv7());
    const name = `${prefix}-server`;
    yield* Effect.acquireRelease(
      docker([
        "run",
        "--detach",
        ...labels,
        "--name",
        name,
        "--network",
        network,
        "--dns-search",
        ".",
        // The dev server prints its root token: nothing records the output.
        "--log-driver",
        "none",
        // The token arrives in memory, after the start: not in Docker's configuration, the server's arguments or a
        // file on disk. The server reads and deletes it, and writes it nowhere (-dev-no-store-token).
        "--tmpfs",
        "/handoff:mode=1777",
        "--entrypoint",
        "sh",
        image,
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
      ]),
      () => docker(["rm", "--force", "--volumes", name]).pipe(Effect.orDie),
    ).pipe(Scope.provide(scope));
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
    const ip = yield* docker([
      "inspect",
      "--format",
      `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`,
      name,
    ]);
    const address = `http://${ip}:8200`;

    const setup = Effect.gen(function* () {
      const bao = yield* OpenBaoClient.make.pipe(
        Effect.provideService(Credentials, Effect.succeed({ address, token: rootToken })),
        Effect.provideContext(http),
      );
      // Up: the token answers.
      yield* bao
        .request({
          method: "GET",
          path: "auth/token/lookup-self",
          operation: "waiting for the server",
        })
        .pipe(
          Effect.retry({
            schedule: Schedule.spaced("250 millis").pipe(Schedule.upTo({ duration: "60 seconds" })),
          }),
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
            bao.write(`kv/data/${secret}`, `writing secret ${secret}`, {
              data: Record.map(values, Redacted.value),
            }),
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
  (effect, _options?: OpenBaoStageOptions) =>
    Effect.mapError(effect, (cause) =>
      Schema.is(OpenBaoStageError)(cause)
        ? cause
        : OpenBaoStageError.make({ message: `OpenBao stage: ${cause.message}`, cause }),
    ),
);
