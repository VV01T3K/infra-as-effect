import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { OpenBaoClient } from "../providers/OpenBao/Client.ts";
import { type Connection, Credentials } from "../providers/OpenBao/Credentials.ts";
import { mounts } from "./Access.ts";
import { readSecret } from "./Secret.ts";

/** What a deploy needs besides its OpenBao login, as the stacks take it from the environment
 * (docs/decisions.md, "Access and secrets"). */
const deploySecretKeys = [
  "ALCHEMY_STATE_PASSPHRASE",
  "STATE_BUCKET_ENDPOINT",
  "STATE_BUCKET_NAME",
  "STATE_BUCKET_ACCESS_KEY_ID",
  "STATE_BUCKET_SECRET_ACCESS_KEY",
  "RESTIC_PASSWORD",
  "OPENBAO_SEAL_KEY",
] as const;

export type DeploySecrets = Readonly<Record<(typeof deploySecretKeys)[number], Redacted.Redacted>>;

/** Where they are in OpenBao's `kv`. The owner's password manager has them too, for a build from nothing. */
const deploySecretPath = "services/deploy";

/** Saves the deploys' secrets in OpenBao: the bootstrap run's last step. */
export const saveDeploySecrets = Effect.fn("Lab.saveDeploySecrets")(function* (
  secrets: DeploySecrets,
) {
  const bao = yield* OpenBaoClient;
  yield* bao.write(`${mounts.kv}/data/${deploySecretPath}`, "saving the deploys' secrets", {
    data: Record.map(secrets, Redacted.value),
  });
});

/** The deploys' secrets, from OpenBao. */
export const readDeploySecrets = readSecret(deploySecretPath, deploySecretKeys).pipe(
  Effect.map((value): DeploySecrets => ({
    ALCHEMY_STATE_PASSPHRASE: value("ALCHEMY_STATE_PASSPHRASE"),
    STATE_BUCKET_ENDPOINT: value("STATE_BUCKET_ENDPOINT"),
    STATE_BUCKET_NAME: value("STATE_BUCKET_NAME"),
    STATE_BUCKET_ACCESS_KEY_ID: value("STATE_BUCKET_ACCESS_KEY_ID"),
    STATE_BUCKET_SECRET_ACCESS_KEY: value("STATE_BUCKET_SECRET_ACCESS_KEY"),
    RESTIC_PASSWORD: value("RESTIC_PASSWORD"),
    OPENBAO_SEAL_KEY: value("OPENBAO_SEAL_KEY"),
  })),
);

/** OpenBao's JWT login for the lab's CI, and its role for deploys (`LabForgejo` makes them). */
export const ciLogin = { mount: "jwt", role: "ci-deploy" } as const;

/** Nothing here can log in to OpenBao. */
export class NoDeployLogin extends Schema.TaggedError<
  NoDeployLogin,
  { readonly brand: unique symbol }
>()("NoDeployLogin", {}) {
  override get message() {
    return "no login for OpenBao: set BAO_TOKEN, or run in a CI job with `enable-openid-connect: true`";
  }
}

const JobToken = Schema.Struct({ value: Schema.RedactedFromValue(Schema.String) });
const Login = Schema.Struct({
  auth: Schema.Struct({ client_token: Schema.RedactedFromValue(Schema.String) }),
});

/** The CI job's own token, from Forgejo, for `audience`. */
const jobToken = Effect.fnUntraced(function* (audience: string) {
  const request = yield* Config.all({
    url: Config.String("ACTIONS_ID_TOKEN_REQUEST_URL"),
    token: Config.Redacted("ACTIONS_ID_TOKEN_REQUEST_TOKEN"),
  }).pipe(Effect.mapError(() => NoDeployLogin.make()));
  const http = yield* HttpClient.HttpClient;
  const answer = yield* HttpClientRequest.get(request.url).pipe(
    HttpClientRequest.setUrlParam("audience", audience),
    HttpClientRequest.bearerToken(request.token),
    http.execute,
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(JobToken)),
  );
  return answer.value;
});

/**
 * A deploy's login to OpenBao at `address`: the token in `BAO_TOKEN`, or in a CI job the one OpenBao gives for the job's
 * own token, which it takes only from the lab's repository, its `main` and the deploy runner.
 */
export const deployLogin = Effect.fn("Lab.deployLogin")(function* (address: string) {
  const given = yield* Config.option(Config.Redacted("BAO_TOKEN"));
  if (Option.isSome(given)) return { address, token: given.value } satisfies Connection;
  const jwt = yield* jobToken(address);
  const bao = yield* OpenBaoClient.make.pipe(
    // A login needs no token.
    Effect.provideService(Credentials, Effect.succeed({ address, token: Redacted.make("") })),
  );
  const { auth } = yield* bao
    .request({
      method: "POST",
      path: `auth/${ciLogin.mount}/login`,
      operation: "logging in as a CI job",
      body: { role: ciLogin.role, jwt: Redacted.value(jwt) },
    })
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Login)));
  return { address, token: auth.client_token } satisfies Connection;
});
