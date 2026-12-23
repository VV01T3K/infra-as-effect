// A deploy's login and secrets, against a dev server of OpenBao. The CI job's side is a server here that hands out the
// job's token as Forgejo does; Forgejo's own is tested in test/Git/Forgejo.test.ts.
import { expect } from "bun:test";
import * as Test from "@alchemy.run/test/Bun";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as Lab from "../../src/Lab/index.ts";
import * as OpenBao from "../../src/providers/OpenBao/index.ts";
import { makeIssuer } from "../fixtures/Issuer.ts";
import * as OpenBaoStage from "../fixtures/OpenBaoServer.ts";

const { test, beforeAll } = Test.make({ providers: Layer.empty });

const requestToken = "the job's own";

const fixture = beforeAll(
  Effect.gen(function* () {
    const stage = yield* OpenBaoStage.make({
      name: "deploy-login",
      secrets: { "services/other": { key: Redacted.make("value") } },
    });
    const bao = yield* OpenBao.OpenBaoClient.make.pipe(
      Effect.provideService(
        OpenBao.Credentials,
        Effect.succeed({ address: stage.address, token: stage.deployToken }),
      ),
    );
    const issuer = yield* makeIssuer;
    const { mount, role } = Lab.ciLogin;
    // What `LabForgejo` makes, with a key given instead of Forgejo's address.
    yield* bao.write(`sys/policies/acl/${role}`, "test", { policy: OpenBao.deployPolicy });
    yield* bao.write(`sys/auth/${mount}`, "test", { type: "jwt" });
    yield* bao.write(`auth/${mount}/config`, "test", {
      bound_issuer: issuer.url,
      jwt_validation_pubkeys: [issuer.publicKeyPem],
      jwt_supported_algs: ["ES256"],
    });
    yield* bao.write(`auth/${mount}/role/${role}`, "test", {
      role_type: "jwt",
      user_claim: "sub",
      bound_audiences: [stage.address],
      bound_claims: { ref: "refs/heads/main" },
      token_policies: [role],
      token_type: "batch",
      token_ttl: 300,
    });
    /** A CI job on `ref`: the environment it runs with. */
    const job = Effect.fnUntraced(function* (ref: string) {
      const context = yield* Effect.context();
      const run = Effect.runPromiseWith(context);
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: (request) => {
              if (request.headers.get("authorization") !== `Bearer ${requestToken}`) {
                return new Response("no", { status: 401 });
              }
              const aud = new URL(request.url).searchParams.get("audience");
              return issuer.sign({ aud, sub: "job", ref }).pipe(
                Effect.map((value) => Response.json({ value })),
                run,
              );
            },
          }),
        ),
        (running) => Effect.promise(() => running.stop(true)),
      );
      return {
        ACTIONS_ID_TOKEN_REQUEST_URL: `http://127.0.0.1:${server.port}/token?api-version=2.0`,
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: requestToken,
      };
    });
    return { stage, job };
  }),
  { timeout: 120_000 },
);

const login = (address: string, env: Readonly<Record<string, string>>) =>
  Lab.deployLogin(address).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
  );

/** Calls OpenBao with `connection`. */
const as = (connection: OpenBao.Connection) =>
  Effect.provideServiceEffect(
    OpenBao.OpenBaoClient,
    OpenBao.OpenBaoClient.make.pipe(
      Effect.provideService(OpenBao.Credentials, Effect.succeed(connection)),
    ),
  );

const secrets: Lab.DeploySecrets = {
  ALCHEMY_STATE_PASSPHRASE: Redacted.make("passphrase"),
  RESTIC_PASSWORD: Redacted.make("restic"),
  OPENBAO_SEAL_KEY: Redacted.make("seal"),
};

test(
  "a job on main logs in with its own token and has what the bootstrap run saved",
  Effect.gen(function* () {
    const { stage, job } = yield* fixture;
    const env = yield* job("refs/heads/main");
    const connection = yield* login(stage.address, env);

    const missing = yield* Lab.readDeploySecrets.pipe(as(connection), Effect.flip);
    expect(missing).toBeInstanceOf(Lab.SecretMissing);

    const bootstrap = yield* login(stage.address, {
      BAO_TOKEN: Redacted.value(stage.deployToken),
    });
    yield* Lab.saveDeploySecrets(secrets).pipe(as(bootstrap));
    const read = yield* Lab.readDeploySecrets.pipe(as(connection));
    expect(Record.map(read, Redacted.value)).toEqual(Record.map(secrets, Redacted.value));
  }).pipe(Effect.scoped),
);

test(
  "a job on another branch is refused, and without a token there is no login",
  Effect.gen(function* () {
    const { stage, job } = yield* fixture;
    const env = yield* job("refs/heads/other");
    const refused = yield* login(stage.address, env).pipe(Effect.flip);
    expect(refused).toBeInstanceOf(OpenBao.OpenBaoRequestFailed);
    const nothing = yield* login(stage.address, {}).pipe(Effect.flip);
    expect(nothing).toBeInstanceOf(Lab.NoDeployLogin);
  }).pipe(Effect.scoped),
);

test(
  "a stack has its secrets from OpenBao, and doesn't deploy without one",
  Effect.gen(function* () {
    const { stage } = yield* fixture;
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "iae-secrets-test-" });
    const root = `${import.meta.dir}/../..`;
    const deploy = Effect.fnUntraced(function* (keys: string) {
      const child = yield* ChildProcess.make(
        process.execPath,
        [
          `${root}/node_modules/alchemy/bin/cli.js`,
          "deploy",
          `${import.meta.dir}/fixtures/stack.ts`,
          "--yes",
        ],
        {
          cwd: directory,
          env: {
            BAO_ADDR: stage.address,
            BAO_TOKEN: Redacted.value(stage.deployToken),
            FIXTURE_KEYS: keys,
            // Not the one it gets.
            key: "from the environment",
            ALCHEMY_TELEMETRY_DISABLED: "1",
          },
          extendEnv: true,
        },
      );
      const [output, exitCode] = yield* Effect.all(
        [child.all.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
        { concurrency: "unbounded" },
      );
      return { output, exitCode: Number(exitCode) };
    }, Effect.scoped);

    const deployed = yield* deploy("key");
    expect(deployed.output).toContain("5 characters");
    expect(deployed.exitCode).toBe(0);

    const refused = yield* deploy("key,other");
    expect(refused.output).toContain(
      "OpenBao's kv/services/other has no other: put it there first",
    );
    expect(refused.exitCode).not.toBe(0);
  }).pipe(Effect.scoped),
  { timeout: 60_000 },
);
