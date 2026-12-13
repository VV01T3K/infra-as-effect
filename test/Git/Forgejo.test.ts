/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// Forgejo, its runners and CI's login on three dev guests and an OpenBao dev server, with no way out. Pushed jobs try
// to log in to OpenBao: only the deploy runner's job on main may.
import { expect } from "bun:test";
import * as Docker from "@alchemy.run/docker";
import { DockerEnvironment } from "@alchemy.run/docker/Docker";
import * as Test from "@alchemy.run/test/Bun";
import * as Output from "alchemy/Output";
import * as Plan from "alchemy/Plan";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import { State } from "alchemy/State";
import { encodeState, REDACTED_MARKER } from "alchemy/State/StateEncoding";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Data from "../../src/Backups/Data.ts";
import * as Git from "../../src/Git/index.ts";
import * as Process from "../../src/lib/Process.ts";
import { CertificateAuthority } from "../../src/lib/Ssh/CertificateAuthority.ts";
import { makeIdentity, type Options, SshClient } from "../../src/lib/Ssh/SshClient.ts";
import * as DockerSsh from "../../src/providers/Docker/index.ts";
import * as Forgejo from "../../src/providers/Forgejo/index.ts";
import * as Host from "../../src/providers/Host/index.ts";
import * as OpenBao from "../../src/providers/OpenBao/index.ts";
import type { PinnedImage, Target } from "../../src/Target.ts";
import * as Dev from "../fixtures/DevGuests.ts";
import { docker, eventually } from "../fixtures/Docker.ts";
import * as OpenBaoStage from "../fixtures/OpenBaoServer.ts";

/** What jobs run in: a small pinned Alpine image with sh, curl, sed and sha256sum. */
const jobImage: PinnedImage = {
  name: "docker.io/curlimages/curl",
  tag: "8.24.0@sha256:7e4453d5b75226300a567e6b7b865d8c0da503d1550bbf5cd57849d69c8d9d4c",
};

const admin = { username: "infra", email: "infra@example.test" };
const owner = admin.username;
const repositoryName = "lab";
const botName = "ci-bot";
/** The audience jobs ask their ID token for. */
const audience = "https://bao.example.test";
const deployRole = "ci-deploy";
const deploySecretPath = "ci/deploy";

const login = Deferred.makeUnsafe<Options>();
const dockerConfig = Deferred.makeUnsafe<string>();
const baoConnection = Deferred.makeUnsafe<OpenBao.Connection>();

const { test, beforeAll } = Test.make({
  providers: Layer.mergeAll(
    DockerSsh.providers(),
    Host.providers(),
    Forgejo.providers(),
    OpenBao.providers().pipe(
      Layer.provide(baoConnection.pipe(Deferred.await, Layer.succeed(OpenBao.Credentials))),
    ),
  ).pipe(
    Layer.provide(
      login.pipe(Deferred.await, Effect.flatMap(SshClient.make), Layer.effect(SshClient)),
    ),
    Layer.provide(
      dockerConfig.pipe(
        Deferred.await,
        Effect.map((directory) => ({ DOCKER_CONFIG: directory })),
        Layer.effect(DockerEnvironment),
      ),
    ),
    Layer.orDie,
  ),
});

const openssl = (args: ReadonlyArray<string>) => Process.run("openssl", args);

/** A CA, and a certificate from it for Forgejo at `address`: what the lab's CA would give Forgejo. */
const makeTls = Effect.fnUntraced(function* (directory: string, address: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = (name: string) => path.join(directory, name);
  const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes"];
  yield* openssl([
    "req",
    "-x509",
    ...ec,
    "-keyout",
    file("ca.key"),
    "-out",
    file("ca.pem"),
    "-days",
    "1",
    "-subj",
    "/CN=iae-forgejo-test-ca",
  ]);
  yield* openssl([
    "req",
    ...ec,
    "-keyout",
    file("tls.key"),
    "-out",
    file("tls.csr"),
    "-subj",
    `/CN=${address}`,
  ]);
  yield* fs.writeFileString(file("ext"), `subjectAltName=IP:${address}\n`);
  yield* openssl([
    "x509",
    "-req",
    "-in",
    file("tls.csr"),
    "-CA",
    file("ca.pem"),
    "-CAkey",
    file("ca.key"),
    "-CAcreateserial",
    "-out",
    file("tls.pem"),
    "-days",
    "1",
    "-extfile",
    file("ext"),
  ]);
  const key = yield* fs.readFileString(file("tls.key"));
  const tls: Git.ForgejoTls = {
    certificate: yield* fs.readFileString(file("tls.pem")),
    key: Redacted.make(key),
    ca: yield* fs.readFileString(file("ca.pem")),
  };
  yield* fs.remove(file("ca.key"));
  yield* fs.remove(file("tls.key"));
  return { tls, caFile: file("ca.pem") };
});

const fixture = beforeAll(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const ca = yield* CertificateAuthority.makeLocal;
    // Before the guests: the next run after a killed one then removes OpenBao, which is on the guests' network, before
    // that network.
    const bao = yield* OpenBaoStage.make({ name: "git-forgejo" });
    const stage = yield* Dev.make({ name: "git-forgejo", guests: 3 }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );
    const [forgejoGuest, checkGuest, deployGuest] = yield* Effect.fromOption(
      Option.all([Arr.get(stage.guests, 0), Arr.get(stage.guests, 1), Arr.get(stage.guests, 2)]),
    );
    const identity = yield* makeIdentity({ principals: ["root"], validity: "1 hour" }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );
    yield* Deferred.succeed(login, { identity, knownHosts: stage.knownHosts, user: "root" });
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "iae-forgejo-test-" });
    const config = path.join(directory, "docker");
    yield* fs.makeDirectory(config);
    yield* Deferred.succeed(dockerConfig, config);

    // OpenBao on the guests' network too: it fetches Forgejo's keys there, and jobs log in there. Disconnected
    // before the stages go.
    yield* Effect.acquireRelease(docker(["network", "connect", stage.network, bao.name]), () =>
      docker(["network", "disconnect", stage.network, bao.name]).pipe(Effect.orDie),
    );
    const baoOnLab = yield* docker([
      "inspect",
      "--format",
      `{{(index .NetworkSettings.Networks "${stage.network}").IPAddress}}`,
      bao.name,
    ]);
    yield* Deferred.succeed(baoConnection, { address: bao.address, token: bao.deployToken });
    const http = yield* HttpClient.HttpClient;
    const baoClient = yield* OpenBao.OpenBaoClient.make.pipe(
      Effect.provideService(
        OpenBao.Credentials,
        Effect.succeed({ address: bao.address, token: bao.deployToken }),
      ),
      Effect.provideService(HttpClient.HttpClient, http),
    );

    const { tls, caFile } = yield* makeTls(directory, forgejoGuest.address);
    return {
      forgejoGuest,
      checkGuest,
      deployGuest,
      guests: stage.guests,
      directory,
      tls,
      caFile,
      bao: { ...bao, onLab: `http://${baoOnLab}:8200`, client: baoClient },
    };
  }),
  { timeout: 300_000 },
);

type Fixture = Effect.Success<typeof fixture>;

const forgejoUrl = (f: Fixture) => `https://${f.forgejoGuest.address}:3000/`;

/** The guest's Docker over SSH, as a component's target. */
const target = (guest: Dev.Guest, id: string) =>
  Docker.Context(id, { docker: `host=ssh://root@${guest.address}` }).pipe(
    Effect.map((context): Target => ({ host: guest.address, context })),
  );

/** Forgejo, its setup, both runners and CI's login. */
const lab = (f: Fixture) =>
  Effect.gen(function* () {
    const forgejoTarget = yield* target(f.forgejoGuest, "engine-forgejo");
    const checkTarget = yield* target(f.checkGuest, "engine-check");
    const deployTarget = yield* target(f.deployGuest, "engine-deploy");

    const forgejo = yield* Git.Forgejo("forgejo", {
      target: forgejoTarget,
      url: forgejoUrl(f),
      tls: f.tls,
      // The dev server's own kv-v2 engine.
      secrets: { mount: "secret", path: "services/forgejo" },
      admin,
      backup: Data.exempt("a test's Forgejo, removed with the test"),
    });
    const connection = forgejo.connection;

    const bot = yield* Forgejo.User("bot", {
      forgejo: connection,
      username: botName,
      email: `${botName}@example.test`,
    });
    const repository = yield* Forgejo.Repository("repository", {
      forgejo: connection,
      owner,
      name: repositoryName,
      description: "The lab's code",
    });
    yield* Forgejo.Collaborator("bot-access", {
      forgejo: connection,
      owner: repository.owner,
      repository: repository.name,
      username: bot.username,
      permission: "write",
    });
    const token = yield* Forgejo.AccessToken("bot-token", {
      forgejo: connection,
      username: bot.username,
      name: "push",
      scopes: ["write:repository", "read:user"],
    });

    const forgejoRef = { connection, url: forgejo.url, ca: forgejo.ca };
    const check = yield* Git.ForgejoRunner("check-runner", {
      target: checkTarget,
      forgejo: forgejoRef,
      scope: { kind: "instance" },
      name: "check",
      labels: { check: jobImage },
    });
    const deploy = yield* Git.ForgejoRunner("deploy-runner", {
      target: deployTarget,
      forgejo: forgejoRef,
      scope: { kind: "repository", owner: repository.owner, repository: repository.name },
      name: "deploy",
      labels: { deploy: jobImage },
    });

    // What only a deploy job may read.
    const deploySecret = yield* OpenBao.GeneratedSecret("deploy-secret", {
      mount: "secret",
      path: deploySecretPath,
      keys: { canary: {} },
    });
    const policy = yield* OpenBao.Policy("deploy-policy", {
      name: deployRole,
      policy: `path "secret/data/${deploySecretPath}" {\n  capabilities = ["read"]\n}\n`,
    });
    yield* Git.CiLogin("ci-login", {
      forgejo,
      audience,
      roles: {
        [deployRole]: {
          repository: {
            fullName: Output.interpolate`${repository.owner}/${repository.name}`,
            id: repository.id,
          },
          ref: "refs/heads/main",
          events: ["push", "workflow_dispatch"],
          sourceAddresses: [`${f.deployGuest.address}/32`],
          policies: [policy.name],
        },
      },
    });

    return {
      container: forgejo.container.name,
      connection,
      password: connection.pipe(Output.map((c) => c.password)),
      token: token.token,
      canary: deploySecret.values,
      forgejoSecrets: f.tls.key,
      checkRunner: check.registration.uuid,
      checkRunnerToken: check.registration.token,
      deployRunner: deploy.registration.uuid,
      deployRunnerToken: deploy.registration.token,
    };
    // The test's data goes with it.
  }).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "destroy"));

/** Runs `script` in the guest without SSH: what the tests observe does not go through the providers. */
const inGuest = (guest: Dev.Guest, script: string, stdin?: string) =>
  Process.run("docker", ["exec", "-i", guest.name, "sh", "-c", script], {
    stdin: stdin ?? "",
  }).pipe(Effect.map(Str.trim));

/** The regular files under the guest's `/opt` and Docker volumes that hold `secret`, given on standard input. */
const filesHolding = (guest: Dev.Guest, secret: Redacted.Redacted) =>
  inGuest(
    guest,
    'p=$(mktemp) && cat > "$p" && find /opt /var/lib/docker/volumes -type f -exec grep -lF -f "$p" {} + ; rm -f "$p"',
    Redacted.value(secret),
  );

/** What a guest holds that the lab could leave behind. */
const leftovers = (guest: Dev.Guest) =>
  Effect.all(
    {
      containers: inGuest(guest, "docker ps -a --format '{{.Names}}'"),
      networks: inGuest(guest, "docker network ls --filter type=custom --format '{{.Name}}'"),
      volumes: inGuest(guest, "docker volume ls -q"),
      images: inGuest(guest, "docker images -a -q --no-trunc"),
      files: inGuest(guest, "ls -A /opt"),
    },
    { concurrency: 1 },
  );

class Unexpected extends Schema.TaggedError<Unexpected, { readonly brand: unique symbol }>()(
  "Unexpected",
  { message: Schema.String },
) {}

const parseJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/**
 * Calls Forgejo's API from this computer, trusting only the test's CA, with `auth` (a curl config line: `user = ...`
 * or a header) given on standard input, never as an argument.
 */
const api = (f: Fixture, auth: string, path: string) =>
  Process.run(
    "curl",
    [
      "--silent",
      "--show-error",
      "--fail",
      "--max-time",
      "10",
      "--cacert",
      f.caFile,
      "--config",
      "-",
      `${forgejoUrl(f)}api/v1/${path}`,
    ],
    { stdin: `${auth}\n` },
  );

/** The page at `path` of Forgejo's web UI, as a visitor not logged in gets it, trusting only the test's CA. */
const page = (f: Fixture, path: string) =>
  Process.run("curl", [
    "--silent",
    "--show-error",
    "--fail",
    "--max-time",
    "10",
    "--cacert",
    f.caFile,
    `${forgejoUrl(f)}${path}`,
  ]);

const asAdmin = (password: Redacted.Redacted) =>
  `user = "${admin.username}:${Redacted.value(password)}"`;

const Run = Schema.Struct({
  id: Schema.Int,
  status: Schema.String,
  workflow_id: Schema.String,
  prettyref: Schema.String,
});
const Runs = Schema.Struct({ workflow_runs: Schema.Array(Run) });
const Jobs = Schema.Array(Schema.Struct({ id: Schema.Int }));

/** What a job printed and its runner logged, without the step's script, which the log repeats. */
const printed = (log: string) =>
  Arr.join(
    Arr.filter(Str.split(log, "\n"), (line) => !Str.includes("⭐ Run")(line)),
    "\n",
  );

interface Finished {
  readonly workflow: string;
  readonly ref: string;
  readonly status: string;
  readonly log: string;
}

/** Waits until the repository has `count` runs, all finished, and returns each with its one job's log. */
const finishedRuns = (f: Fixture, password: Redacted.Redacted, count: number) =>
  Effect.gen(function* () {
    const auth = asAdmin(password);
    const runs = yield* eventually(
      api(f, auth, `repos/${owner}/${repositoryName}/actions/runs`).pipe(
        Effect.flatMap(parseJson),
        Effect.flatMap(Schema.decodeUnknownEffect(Runs)),
        Effect.map((answer) => answer.workflow_runs),
        Effect.filterOrFail(
          (all) =>
            all.length === count &&
            Arr.every(
              all,
              (run) =>
                run.status !== "running" && run.status !== "waiting" && run.status !== "blocked",
            ),
          (all) =>
            Unexpected.make({
              message: `runs: ${Arr.join(
                Arr.map(all, (run) => `${run.workflow_id}@${run.prettyref}: ${run.status}`),
                ", ",
              )}`,
            }),
        ),
      ),
      { every: "1 second", within: "300 seconds" },
    );
    return yield* Effect.forEach(
      runs,
      (run) =>
        Effect.gen(function* () {
          const jobs = yield* api(
            f,
            auth,
            `repos/${owner}/${repositoryName}/actions/runs/${run.id}/jobs`,
          ).pipe(Effect.flatMap(parseJson), Effect.flatMap(Schema.decodeUnknownEffect(Jobs)));
          const job = yield* Effect.fromOption(Arr.head(jobs));
          const log = yield* api(
            f,
            auth,
            `repos/${owner}/${repositoryName}/actions/jobs/${job.id}/logs`,
          );
          const finished: Finished = {
            workflow: run.workflow_id,
            ref: run.prettyref,
            status: run.status,
            log: printed(log),
          };
          return finished;
        }),
      { concurrency: 1 },
    );
  });

/**
 * A workflow whose job runs on `label`, asks Forgejo for an ID token, and tries to log in to OpenBao as the deploy
 * role and read the deploy secret. It prints what OpenBao answered and the secret's hash, never the secret.
 */
const workflow = (f: Fixture, label: string) => `on: [push]
jobs:
  login:
    runs-on: ${label}
    enable-openid-connect: true
    steps:
      - shell: sh
        run: |
          cat > /tmp/forgejo-ca.pem <<'EOF'
${Arr.join(
  Arr.map(Str.split(Str.trim(f.tls.ca), "\n"), (line) => `          ${line}`),
  "\n",
)}
          EOF
          jwt=$(curl -fsS --cacert /tmp/forgejo-ca.pem -H "Authorization: Bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \\
            "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=${audience}" | sed -n 's/.*"value":"\\([^"]*\\)".*/\\1/p')
          echo "id token: \${#jwt} characters"
          answer=$(curl -sS -w '\\n%{http_code}' -X POST -d "{\\"role\\":\\"${deployRole}\\",\\"jwt\\":\\"$jwt\\"}" ${f.bao.onLab}/v1/auth/jwt/login)
          echo "login: HTTP $(echo "$answer" | tail -n 1)"
          echo "answer: $(echo "$answer" | head -n 1 | sed 's/"client_token":"[^"]*"/"client_token":"(hidden)"/; s/"accessor":"[^"]*"/"accessor":"(hidden)"/')"
          token=$(echo "$answer" | sed -n 's/.*"client_token":"\\([^"]*\\)".*/\\1/p')
          if [ -n "$token" ]; then
            canary=$(curl -fsS -H "X-Vault-Token: $token" ${f.bao.onLab}/v1/secret/data/${deploySecretPath} | sed -n 's/.*"canary":"\\([^"]*\\)".*/\\1/p')
            echo "deploy secret sha256: $(printf '%s' "$canary" | sha256sum | cut -d ' ' -f 1)"
          fi
`;

/** Pushes `branch` of a repository holding both workflows, as the bot with its token, from this computer. */
const push = Effect.fnUntraced(function* (f: Fixture, token: Redacted.Redacted, branch: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const work = path.join(f.directory, "work");
  const credentials = path.join(f.directory, "git-credentials");
  const git = (args: ReadonlyArray<string>) =>
    Process.run("git", [
      "-C",
      work,
      "-c",
      `http.sslCAInfo=${f.caFile}`,
      "-c",
      `credential.helper=store --file=${credentials}`,
      "-c",
      "user.name=CI Bot",
      "-c",
      `user.email=${botName}@example.test`,
      ...args,
    ]);
  if (!(yield* fs.exists(work))) {
    yield* fs.makeDirectory(path.join(work, ".forgejo", "workflows"), { recursive: true });
    const remote = new URL(`${owner}/${repositoryName}.git`, forgejoUrl(f));
    yield* fs.writeFileString(
      credentials,
      `https://${botName}:${Redacted.value(token)}@${remote.host}\n`,
      { mode: 0o600 },
    );
    yield* fs.writeFileString(
      path.join(work, ".forgejo", "workflows", "check.yml"),
      workflow(f, "check"),
    );
    yield* fs.writeFileString(
      path.join(work, ".forgejo", "workflows", "deploy.yml"),
      workflow(f, "deploy"),
    );
    yield* git(["init", "--quiet", "--initial-branch", "main"]);
    yield* git(["add", "."]);
    yield* git(["commit", "--quiet", "--message", "Both workflows"]);
    yield* git(["remote", "add", "origin", remote.href]);
  }
  yield* git(["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`]);
});

/** The resources a plan changes, with what it does to each. */
const changes = (plan: Plan.Plan) =>
  Record.fromEntries(
    Arr.flatMap(Plan.describePlan(plan).resources, (row) =>
      row.action === "noop" ? [] : [[row.logicalId, row.action] as const],
    ),
  );

/** Every record of the stack's state as a store writes it, with each `Redacted` value left out: what a store seals. */
const unsealedState = Effect.gen(function* () {
  const state = yield* yield* State;
  const toJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
  const withoutSecrets = (value: unknown): unknown => {
    if (Arr.isArray(value)) return Arr.map(value, withoutSecrets);
    if (Predicate.isObject(value)) {
      const record: Readonly<Record<string, unknown>> = value;
      return Predicate.hasProperty(record, REDACTED_MARKER)
        ? "(sealed)"
        : Record.map(record, withoutSecrets);
    }
    return value;
  };
  const texts: Array<string> = [];
  for (const stack of yield* state.listStacks()) {
    for (const stage of yield* state.listStages(stack)) {
      for (const fqn of yield* state.list({ stack, stage })) {
        const record = yield* state.get({ stack, stage, fqn });
        const text = yield* toJson(withoutSecrets(encodeState(record)));
        texts.push(text);
      }
    }
  }
  return texts;
});

const byWorkflow = (runs: ReadonlyArray<Finished>, name: string) =>
  Effect.fromOption(Arr.findFirst(runs, (run) => run.workflow === name));

const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

test.provider(
  "Forgejo comes up with its secrets from OpenBao, its setup works, both runners run pushed jobs, only the deploy runner's main job gets the deploy secret, no secret is in state unsealed, and destroy leaves nothing",
  (stack) =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* stack.destroy();
      const before = yield* Effect.forEach(f.guests, leftovers, { concurrency: 1 });

      const deployed = yield* stack.deploy(lab(f));
      const password = deployed.password;

      // Up, at its own address with its own certificate, the administrator's password OpenBao's.
      const version = yield* api(f, asAdmin(password), "version");
      expect(version).toContain("17.0.3");
      const fromBao = yield* f.bao.client.read(
        "secret/data/services/forgejo",
        "reading Forgejo's secrets",
        Schema.Struct({ data: Schema.Record(Schema.String, Schema.String) }),
      );
      expect(fromBao?.data["adminPassword"]).toBe(Redacted.value(password));
      // On the guest only in its secret file, in a folder only root may enter.
      const onDisk = yield* filesHolding(f.forgejoGuest, password);
      expect(onDisk).toBe("/opt/forgejo-secrets/admin_password");
      const secretFiles = yield* inGuest(
        f.forgejoGuest,
        "stat -c '%n %a %u:%g' /opt/forgejo-secrets /opt/forgejo-secrets/*",
      );
      expect(Str.split(secretFiles, "\n")).toEqual([
        "/opt/forgejo-secrets 700 0:0",
        ...Arr.map(
          ["admin_password", "internal_token", "jwt_secret", "secret_key", "tls.key"],
          (name) => `/opt/forgejo-secrets/${name} 444 0:0`,
        ),
      ]);
      // The backup's dump: the data as a tar, taken while Forgejo is paused, and Forgejo running again after it.
      const dumped = yield* inGuest(
        f.forgejoGuest,
        `rm -rf /var/tmp/forgejo-dump && mkdir /var/tmp/forgejo-dump && DUMP=/var/tmp/forgejo-dump && export DUMP && (${Git.dataDump({ container: "forgejo" })}) && tar -tf "$DUMP/forgejo.tar" | grep -c -E '^./(data/gitea.db|git/repositories/)' && docker inspect --format '{{.State.Status}}' forgejo && rm -rf "$DUMP"`,
      );
      expect(Str.split(dumped, "\n")[1]).toBe("running");
      expect(Number(Str.split(dumped, "\n")[0])).toBeGreaterThan(1);
      const runnerToken = yield* inGuest(
        f.deployGuest,
        "stat -c '%n %a %u:%g' /opt/forgejo-runner-secrets/token",
      );
      expect(runnerToken).toBe("/opt/forgejo-runner-secrets/token 444 0:0");
      // No secret is in a container's environment. A PEM key's lines are escaped there one by one.
      const env = yield* Effect.forEach(
        [f.forgejoGuest, f.checkGuest, f.deployGuest],
        (guest) =>
          inGuest(guest, "docker inspect --format '{{json .Config.Env}}' $(docker ps -aq)"),
        { concurrency: 1 },
      ).pipe(Effect.map(Arr.join("\n")));
      expect(env).toContain(`FORGEJO_ADMIN_USERNAME=${admin.username}`);
      const inEnv = Record.filter(
        {
          ...Record.map(fromBao?.data ?? {}, (value) => Redacted.make(value)),
          checkRunnerToken: deployed.checkRunnerToken,
          deployRunnerToken: deployed.deployRunnerToken,
          tlsKey: f.tls.key,
        },
        (secret) =>
          secret.pipe(
            Redacted.value,
            Str.split("\n"),
            Arr.some(
              (line) => line !== "" && !Str.startsWith("-----")(line) && Str.includes(line)(env),
            ),
          ),
      );
      expect(Record.keys(inEnv)).toEqual([]);

      // Nothing changed: the second plan is empty.
      const again = yield* stack.plan(lab(f));
      expect(changes(again)).toEqual({});

      // The token works: as the bot over the API, and for Git, where the bot pushes as a collaborator.
      const me = yield* api(
        f,
        `header = "Authorization: token ${Redacted.value(deployed.token)}"`,
        "user",
      );
      expect(me).toContain(`"login":"${botName}"`);
      yield* push(f, deployed.token, "main");

      // Each runner ran its job; only the deploy runner's job on main logged in and read the deploy secret.
      const canary = yield* Effect.fromOption(Record.get(deployed.canary, "canary"));
      const secretHash = `deploy secret sha256: ${canary.pipe(Redacted.value, sha256)}`;
      const onMain = yield* finishedRuns(f, password, 2);
      const checkOnMain = yield* byWorkflow(onMain, "check.yml");
      const deployOnMain = yield* byWorkflow(onMain, "deploy.yml");
      expect(checkOnMain.status).toBe("success");
      expect(checkOnMain.log).toContain(`Runner ${deployed.checkRunner}`);
      expect(checkOnMain.log).toContain("id token:");
      expect(checkOnMain.log).toContain("login: HTTP 403");
      expect(checkOnMain.log).not.toContain("deploy secret sha256");
      expect(deployOnMain.status).toBe("success");
      expect(deployOnMain.log).toContain(`Runner ${deployed.deployRunner}`);
      expect(deployOnMain.log).toContain("login: HTTP 200");
      expect(deployOnMain.log).toContain(secretHash);

      // Another branch on the deploy runner: no login (the role is bound to main).
      yield* push(f, deployed.token, "feature");
      const all = yield* finishedRuns(f, password, 4);
      const onFeature = Arr.filter(all, (run) => run.ref === "feature");
      const deployOnFeature = yield* byWorkflow(onFeature, "deploy.yml");
      expect(deployOnFeature.log).toContain(`Runner ${deployed.deployRunner}`);
      expect(deployOnFeature.log).toContain("id token:");
      expect(deployOnFeature.log).not.toContain("login: HTTP 200");
      expect(deployOnFeature.log).not.toContain("deploy secret sha256");
      for (const run of [...onMain, ...onFeature]) {
        yield* Effect.log(
          `${run.workflow}@${run.ref}: ${Arr.join(
            Arr.filter(
              Str.split(run.log, "\n"),
              (line) => Str.includes("login: ")(line) || Str.includes("answer: ")(line),
            ),
            " | ",
          )}`,
        );
      }

      // Still nothing to change, with the runners connected and jobs run.
      const third = yield* stack.plan(lab(f));
      expect(changes(third)).toEqual({});

      // Every secret is a Redacted in state, so a store seals it: none is in a record otherwise.
      const records = yield* unsealedState;
      const secrets = [
        Redacted.value(password),
        Redacted.value(deployed.token),
        Redacted.value(canary),
        Redacted.value(deployed.checkRunnerToken),
        Redacted.value(deployed.deployRunnerToken),
        f.tls.key.pipe(Redacted.value, Str.trim),
      ];
      const leaks = Arr.filter(records, (text) =>
        Arr.some(secrets, (secret) => Str.includes(secret)(text)),
      );
      expect(leaks).toEqual([]);

      // Its settings changed on the host and Forgejo restarted: it shows another name. A deploy puts the file back and
      // a new container reads it.
      const named = (name: string) =>
        page(f, "user/login").pipe(
          Effect.filterOrFail(Str.includes(`${name}</title>`), () =>
            Unexpected.make({ message: `Forgejo is not named ${name} yet` }),
          ),
          eventually({ within: "2 minutes" }),
        );
      yield* named("Forgejo");
      yield* inGuest(
        f.forgejoGuest,
        "sed -i 's|^APP_NAME = Forgejo$|APP_NAME = Drifted|' /opt/forgejo/app.ini && docker restart forgejo >/dev/null",
      );
      yield* named("Drifted");
      yield* stack.deploy(lab(f));
      yield* named("Forgejo");

      // A token made by hand under a name the lab then declares: the deploy fails, and the token still works.
      const byHand = yield* api(
        f,
        `${asAdmin(password)}\nrequest = "POST"\nheader = "Content-Type: application/json"\ndata = "{\\"name\\":\\"by-hand\\",\\"scopes\\":[\\"read:user\\"]}"`,
        `admin/users/${botName}/tokens`,
      ).pipe(
        Effect.flatMap(parseJson),
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ sha1: Schema.String }))),
      );
      const taken: unknown = yield* Effect.flip(
        stack.deploy(
          Effect.gen(function* () {
            const out = yield* lab(f);
            return yield* Forgejo.AccessToken("by-hand", {
              forgejo: out.connection,
              username: botName,
              name: "by-hand",
              scopes: ["read:user"],
            });
          }),
        ),
      );
      expect(taken).toBeInstanceOf(Forgejo.ForgejoNameTaken);
      const stillMe = yield* api(f, `header = "Authorization: token ${byHand.sha1}"`, "user");
      expect(stillMe).toContain(`"login":"${botName}"`);

      // A wrong password is refused, never read as "nothing there": the plan fails instead of planning a create.
      const refused: unknown = yield* Effect.flip(
        stack.plan(
          Forgejo.Repository("repository", {
            forgejo: {
              url: forgejoUrl(f),
              username: admin.username,
              password: Redacted.make("wrong-password"),
              ca: f.tls.ca,
            },
            owner,
            name: repositoryName,
          }),
        ),
      );
      expect(refused).toBeInstanceOf(Forgejo.ForgejoForbidden);

      yield* stack.destroy();
      const after = yield* Effect.forEach(f.guests, leftovers, { concurrency: 1 });
      expect(after).toEqual(before);
      // OpenBao keeps nothing of the lab either.
      const secretsLeft = yield* Effect.forEach(
        ["secret/data/services/forgejo", `secret/data/${deploySecretPath}`],
        (secretPath) =>
          f.bao.client
            .read(secretPath, "reading a secret", Schema.Unknown)
            .pipe(Effect.map((found) => (found === undefined ? [] : [secretPath]))),
        { concurrency: 1 },
      );
      expect(Arr.flatten(secretsLeft)).toEqual([]);
      const jwt = yield* f.bao.client.read(
        "sys/auth/jwt",
        "reading the JWT auth method",
        Schema.Unknown,
      );
      expect(jwt).toBeUndefined();
      const policyLeft = yield* f.bao.client.read(
        `sys/policies/acl/${deployRole}`,
        "reading the policy",
        Schema.Unknown,
      );
      expect(policyLeft).toBeUndefined();
    }).pipe(
      // A failed run removes what it deployed too, while the guests are still there.
      Effect.onError(() => stack.destroy().pipe(Effect.ignore)),
    ),
  { timeout: 1_200_000 },
);
