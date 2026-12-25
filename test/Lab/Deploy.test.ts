// A deploy's login and secrets, against a dev server of OpenBao. The CI job's side is a server here that hands out the
// job's token as Forgejo does; Forgejo's own is tested in test/Git/Forgejo.test.ts.
import { expect } from "bun:test";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Lab from "../../src/Lab/index.ts";
import * as Process from "../../src/lib/Process.ts";
import * as OpenBao from "../../src/providers/OpenBao/index.ts";
import { docker } from "../fixtures/Docker.ts";
import * as Test from "../fixtures/Harness.ts";
import { makeIssuer } from "../fixtures/Issuer.ts";
import * as OpenBaoStage from "../fixtures/OpenBaoServer.ts";
import * as FixtureStack from "../fixtures/Stack.ts";

const { test, beforeAll } = Test.make({ providers: Layer.empty });

const requestToken = "the job's own";
const repository = { id: 7, owner: "someone", name: "lab" };
type Claims = Readonly<Record<string, unknown>>;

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
    // The lab's own role, for a job from this computer: the server sees it at its network's gateway. Forgejo's keys are
    // the test's: OpenBao publishes none of its own, and gets the test's once the login is there.
    const gateway = yield* docker([
      "network",
      "inspect",
      "--format",
      "{{(index .IPAM.Config 0).Gateway}}",
      stage.network,
    ]);
    const issuer = yield* makeIssuer;
    const stack = yield* FixtureStack.make(
      "deploy-login-role",
      OpenBao.providers().pipe(
        Layer.provide(
          Layer.succeed(
            OpenBao.Credentials,
            Effect.succeed({ address: stage.address, token: stage.deployToken }),
          ),
        ),
      ),
    );
    yield* stack.deploy(
      Lab.deployJobs({
        forgejo: {
          issuer: issuer.url,
          jwksUrl: "http://127.0.0.1:8200/v1/identity/oidc/.well-known/keys",
          ca: "",
        },
        repository,
        audience: stage.address,
        address: gateway,
      }),
    );
    const config = `auth/${Lab.ciLogin.mount}/config`;
    const deployed = yield* bao.read(
      config,
      "test",
      Schema.Struct({ bound_issuer: Schema.String }),
    );
    yield* bao.write(config, "test", {
      ...deployed,
      jwt_validation_pubkeys: [issuer.publicKeyPem],
      jwt_supported_algs: ["ES256"],
    });
    /** The token Forgejo gives a push to the repository's `main`, but for `claims`. */
    const sign = (claims: Claims = {}) =>
      issuer.sign({
        aud: stage.address,
        sub: "job",
        repository: `${repository.owner}/${repository.name}`,
        repository_id: `${repository.id}`,
        ref: "refs/heads/main",
        event_name: "push",
        ...claims,
      });
    /** A CI job whose token differs in `claims`: the environment it runs with. */
    const job = Effect.fnUntraced(function* (claims: Claims = {}) {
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
              return sign({ aud, ...claims }).pipe(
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
    return { stage, bao, sign, job };
  }),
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
    const env = yield* job();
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
  "a job's login is for an hour, can't be renewed, has the deploys' policy alone, and works only on the deploys' guest",
  Effect.gen(function* () {
    const { stage, bao, sign } = yield* fixture;
    const jwt = yield* sign();
    const { mount, role } = Lab.ciLogin;
    const answer = yield* bao.request({
      method: "POST",
      path: `auth/${mount}/login`,
      operation: "test",
      body: { role, jwt },
    });
    expect(answer?.["auth"]).toMatchObject({
      policies: [role],
      token_type: "batch",
      lease_duration: 60 * 60,
      renewable: false,
    });
    // The same token from another address, the server's own container.
    const refused = yield* Process.exec(
      "docker",
      [
        "exec",
        "--interactive",
        stage.name,
        "bao",
        "write",
        "-address=http://127.0.0.1:8200",
        `auth/${mount}/login`,
        `role=${role}`,
        "jwt=-",
      ],
      { stdin: jwt },
    );
    expect(refused.stderr).toContain("permission denied");
    expect(refused.exitCode).not.toBe(0);
  }),
);

test(
  "a job whose token differs in one claim is refused for that claim, and without a token there is no login",
  Effect.gen(function* () {
    const { stage, job } = yield* fixture;
    const other = {
      repository: "someone/other",
      repository_id: "8",
      ref: "refs/heads/other",
      event_name: "pull_request_target",
    };
    const refusal = Effect.fnUntraced(function* (claims: Claims) {
      const env = yield* job(claims);
      const error = yield* login(stage.address, env).pipe(Effect.flip);
      return error.message;
    });
    for (const [claim, value] of Record.toEntries(other)) {
      const refused = yield* refusal({ [claim]: value });
      expect(refused).toContain(`claim "${claim}" does not match`);
    }
    const audience = yield* refusal({ aud: "https://bao.example.test" });
    expect(audience).toContain("invalid audience (aud) claim");
    const issuer = yield* refusal({ iss: "https://other.example.test" });
    expect(issuer).toContain("invalid issuer (iss) claim");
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
          // Nothing else of this computer's: its BAO_* would name a real server.
          env: {
            PATH: Bun.env["PATH"],
            HOME: Bun.env["HOME"],
            BAO_ADDR: stage.address,
            BAO_TOKEN: Redacted.value(stage.deployToken),
            FIXTURE_KEYS: keys,
            // Not the one it gets.
            key: "from the environment",
            ALCHEMY_TELEMETRY_DISABLED: "1",
          },
          extendEnv: false,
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
);
