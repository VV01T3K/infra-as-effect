/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// The OpenBao provider against a dev server (test/fixtures/OpenBaoServer.ts), with the deploy token only. Each test
// works under paths of its own.
import { expect } from "bun:test";
import * as Test from "@alchemy.run/test/Bun";
import { adopt, OwnedBySomeoneElse } from "alchemy/AdoptPolicy";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import { State } from "alchemy/State";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Base64Url from "effect/encoding/Base64Url";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { CertificateAuthority } from "../../../src/lib/Ssh/CertificateAuthority.ts";
import {
  makeIdentity,
  type Options,
  SshClient,
  SshConnectionError,
} from "../../../src/lib/Ssh/SshClient.ts";
import * as Host from "../../../src/providers/Host/index.ts";
import * as OpenBao from "../../../src/providers/OpenBao/index.ts";
import * as Dev from "../../fixtures/DevGuests.ts";
import * as OpenBaoStage from "../../fixtures/OpenBaoServer.ts";
import { actions } from "../../fixtures/Plan.ts";

interface Ready {
  readonly stage: OpenBaoStage.OpenBaoStage;
  /** The token the stack's providers call with: the deploy token, or the limited one. */
  readonly current: Ref.Ref<Redacted.Redacted>;
}

const ready = Deferred.makeUnsafe<Ready>();

const connection = ready.pipe(
  Deferred.await,
  Effect.map(({ stage, current }) =>
    Ref.get(current).pipe(Effect.map((token) => ({ address: stage.address, token }))),
  ),
  Layer.effect(OpenBao.Credentials),
);

const { test, beforeAll } = Test.make({
  providers: OpenBao.providers().pipe(Layer.provide(connection)),
});

// The Host providers, logging in with an OpenBao-signed certificate once the end-to-end test has one.
const hostLogin = Deferred.makeUnsafe<Options>();
const hostAddress = Deferred.makeUnsafe<string>();
const overSsh = Test.make({
  providers: Host.providers().pipe(
    Layer.provide(
      hostLogin.pipe(
        Deferred.await,
        Effect.flatMap(SshClient.make),
        Layer.effect(SshClient),
        Layer.orDie,
      ),
    ),
  ),
});

/** An ES256 key pair standing in for an issuer such as Forgejo Actions. */
interface Issuer {
  readonly url: string;
  readonly publicKeyPem: string;
  /** A signed JWT with the given claims, valid for five minutes. */
  readonly sign: (claims: Readonly<Record<string, unknown>>) => Effect.Effect<string>;
}

const toJson = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const makeIssuer = Effect.gen(function* () {
  const keys = yield* Effect.promise(() =>
    crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]),
  );
  const spki = yield* Effect.promise(() => crypto.subtle.exportKey("spki", keys.publicKey));
  const lines = Arr.map(
    Arr.chunksOf(Arr.fromIterable(Base64.encode(new Uint8Array(spki))), 64),
    Arr.join(""),
  );
  const url = "https://issuer.test";
  const issuer: Issuer = {
    url,
    publicKeyPem: `-----BEGIN PUBLIC KEY-----\n${Arr.join(lines, "\n")}\n-----END PUBLIC KEY-----\n`,
    sign: (claims) =>
      Effect.gen(function* () {
        const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
        const header = yield* toJson({ alg: "ES256", typ: "JWT" });
        const payload = yield* toJson({ iss: url, iat: now, nbf: now, exp: now + 300, ...claims });
        const input = `${Base64Url.encode(header)}.${Base64Url.encode(payload)}`;
        const signature = yield* Effect.promise(() =>
          crypto.subtle.sign(
            { name: "ECDSA", hash: "SHA-256" },
            keys.privateKey,
            new TextEncoder().encode(input),
          ),
        );
        return `${input}.${Base64Url.encode(new Uint8Array(signature))}`;
      }).pipe(Effect.orDie),
  };
  return issuer;
});

const fixture = beforeAll(
  Effect.gen(function* () {
    const stage = yield* OpenBaoStage.make({ name: "openbao" });
    const current = yield* Ref.make(stage.deployToken);
    yield* Deferred.succeed(ready, { stage, current });
    const http = yield* HttpClient.HttpClient;
    // Out of band: what the tests observe and change by hand goes past the provider, with the deploy token.
    const bao = yield* OpenBao.OpenBaoClient.make.pipe(
      Effect.provideService(
        OpenBao.Credentials,
        Effect.succeed({ address: stage.address, token: stage.deployToken }),
      ),
      Effect.provideService(HttpClient.HttpClient, http),
    );
    const issuer = yield* makeIssuer;
    return { stage, current, bao, issuer };
  }),
  { timeout: 120_000 },
);

interface LabOptions {
  /** Prefixes every path and name: each test has its own. */
  readonly prefix: string;
  readonly issuer: Issuer;
  readonly appRole?: Partial<OpenBao.AppRoleProps>;
  readonly jwtRole?: Partial<OpenBao.JwtRoleProps>;
  readonly userRole?: Partial<OpenBao.SshRoleProps>;
  /** Describes the AppRole method with a policy's name: unknown in the plan of the deploy that makes the policy. */
  readonly describeApprole?: boolean;
  /**
   * What removing the stack does with the engines and CAs; `default`: as declared without a policy.
   * @default "destroy"
   */
  readonly removal?: "destroy" | "retain" | "default";
}

/** Everything the provider manages: a kv engine, both SSH CAs and their roles, a policy, AppRole and JWT logins. */
const lab = (options: LabOptions) =>
  Effect.gen(function* () {
    const p = options.prefix;
    const removal = options.removal ?? "destroy";
    const kept = <A, R>(effect: Effect.Effect<A, never, R>) =>
      removal === "default"
        ? effect
        : effect.pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, removal));
    yield* kept(OpenBao.SecretsMount("kv", { path: `${p}-kv`, type: "kv-v2" }));
    const users = yield* kept(
      OpenBao.SecretsMount("ssh-user", { path: `${p}-ssh-user`, type: "ssh" }),
    );
    const hosts = yield* kept(
      OpenBao.SecretsMount("ssh-host", { path: `${p}-ssh-host`, type: "ssh" }),
    );
    const userCa = yield* kept(OpenBao.SshCa("user-ca", { mount: users.path }));
    const hostCa = yield* kept(OpenBao.SshCa("host-ca", { mount: hosts.path }));
    yield* OpenBao.SshRole("owner", {
      mount: userCa.mount,
      name: "owner",
      certType: "user",
      allowedUsers: ["root"],
      defaultUser: "root",
      ttl: 3600,
      maxTtl: 3600,
      ...options.userRole,
    });
    yield* OpenBao.SshRole("hosts", {
      mount: hostCa.mount,
      name: "hosts",
      certType: "host",
      allowedDomains: ["*"],
      allowBareDomains: true,
      ttl: 86_400,
      maxTtl: 86_400,
    });
    const policy = yield* OpenBao.Policy("policy", {
      name: `${p}-agent`,
      policy: `path "${p}-kv/data/agent/*" {\n  capabilities = ["read"]\n}\n`,
    });
    const description =
      options.describeApprole === true
        ? (yield* OpenBao.Policy("described", {
            name: `${p}-described`,
            policy: `path "${p}-kv/data/none" {\n  capabilities = ["deny"]\n}\n`,
          })).name
        : undefined;
    const approle = yield* OpenBao.AuthMethod("approle", {
      path: `${p}-approle`,
      type: "approle",
      ...(description === undefined ? {} : { description }),
    });
    const agent = yield* OpenBao.AppRole("agent", {
      mount: approle.path,
      name: "agent",
      tokenPolicies: [policy.name],
      tokenType: "batch",
      tokenTtl: 600,
      ...options.appRole,
    });
    const issuer = yield* OpenBao.JwtAuth("issuer", {
      mount: `${p}-jwt`,
      boundIssuer: options.issuer.url,
      publicKeys: [options.issuer.publicKeyPem],
      supportedAlgorithms: ["ES256"],
    });
    yield* OpenBao.JwtRole("ci", {
      mount: issuer.mount,
      name: "ci",
      boundAudiences: ["openbao"],
      boundClaims: {
        repository: "voitech/infra-as-effect",
        event_name: ["push", "workflow_dispatch"],
      },
      tokenPolicies: [policy.name],
      tokenType: "batch",
      tokenTtl: 300,
      ...options.jwtRole,
    });
    return { userCa: userCa.publicKey, hostCa: hostCa.publicKey, roleId: agent.roleId };
  });

const ids = [
  "kv",
  "ssh-user",
  "ssh-host",
  "user-ca",
  "host-ca",
  "owner",
  "hosts",
  "policy",
  "agent",
  "approle",
  "issuer",
  "ci",
] as const;
const allNoop = Record.fromEntries(Arr.map(ids, (id) => [id, "noop"] as const));

const Data = Schema.Record(Schema.String, Schema.Unknown);
const Login = Schema.Struct({
  auth: Schema.Struct({ policies: Schema.Array(Schema.String), token_type: Schema.String }),
});
const decodeLogin = Schema.decodeUnknownEffect(Login);

/** Whether `value`, anywhere inside, holds `secret`; Redacted values are looked into. */
const holds = (value: unknown, secret: string): boolean => {
  if (typeof value === "string") return Str.includes(secret)(value);
  if (Redacted.isRedacted(value)) return holds(Redacted.value(value), secret);
  if (Arr.isArray(value)) return Arr.some(value, (item) => holds(item, secret));
  if (Predicate.isObject(value))
    return Arr.some(Record.values(value), (item) => holds(item, secret));
  return false;
};

test.provider(
  "every resource deploys and works, a second plan is empty, no token is in the state, and destroy removes it all",
  (stack) =>
    Effect.gen(function* () {
      const { bao, issuer, stage } = yield* fixture;
      const p = "create";
      yield* stack.destroy();
      const deployed = yield* stack.deploy(lab({ prefix: p, issuer }));

      // What OpenBao holds, read past the provider.
      const kv = yield* bao.read(`sys/mounts/${p}-kv`, "test", Data);
      expect(kv?.["type"]).toBe("kv");
      expect(kv?.["options"]).toEqual({ version: "2" });
      const userCa = yield* bao.read(`${p}-ssh-user/config/ca`, "test", Data);
      expect(Str.trim(String(userCa?.["public_key"]))).toBe(deployed.userCa);
      expect(deployed.userCa).not.toBe(deployed.hostCa);
      const owner = yield* bao.read(`${p}-ssh-user/roles/owner`, "test", Data);
      // The sentinel: OpenBao reads an empty list as "any option".
      expect(owner?.["allowed_critical_options"]).toBe(OpenBao.noCriticalOptions);

      // The AppRole logs in with its role ID and a secret ID, and gets the policy as a batch token.
      const secret = yield* bao.write(`auth/${p}-approle/role/agent/secret-id`, "test", {});
      const secretId = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ secret_id: Schema.String }),
      )(secret);
      const appLogin = yield* bao
        .request({
          method: "POST",
          path: `auth/${p}-approle/login`,
          operation: "test",
          body: { role_id: deployed.roleId, secret_id: secretId.secret_id },
        })
        .pipe(Effect.flatMap(decodeLogin));
      expect(appLogin.auth.policies).toContain(`${p}-agent`);
      expect(appLogin.auth.token_type).toBe("batch");

      // The JWT role takes the issuer's token for the bound repository, and no other.
      const claims = { aud: "openbao", sub: "repo:voitech/infra-as-effect", event_name: "push" };
      const good = yield* issuer.sign({ ...claims, repository: "voitech/infra-as-effect" });
      const jwtLogin = yield* bao
        .request({
          method: "POST",
          path: `auth/${p}-jwt/login`,
          operation: "test",
          body: { role: "ci", jwt: good },
        })
        .pipe(Effect.flatMap(decodeLogin));
      expect(jwtLogin.auth.policies).toContain(`${p}-agent`);
      const other = yield* issuer.sign({ ...claims, repository: "voitech/other" });
      const refused = yield* Effect.flip(
        bao.request({
          method: "POST",
          path: `auth/${p}-jwt/login`,
          operation: "test",
          body: { role: "ci", jwt: other },
        }),
      );
      expect(refused).toBeInstanceOf(OpenBao.OpenBaoRequestFailed);

      // A request for a critical option is refused: the sentinel allows none.
      const critical = yield* Effect.flip(
        bao.write(`${p}-ssh-user/sign/owner`, "test", {
          public_key: deployed.hostCa,
          valid_principals: "root",
          critical_options: { "force-command": "id" },
        }),
      );
      expect(String(critical)).toContain("critical options not on allowed list");

      const again = yield* stack.plan(lab({ prefix: p, issuer }));
      expect(actions(again)).toEqual(allNoop);

      // The state holds no token: neither the deploy token the providers called with nor any other.
      const rows = yield* Effect.gen(function* () {
        const context = yield* Layer.build(stack.state);
        const store = yield* Context.get(context, State);
        const fqns = yield* store.list({ stack: stack.name, stage: stack.stage });
        return yield* Effect.forEach(
          fqns,
          (fqn) => store.get({ stack: stack.name, stage: stack.stage, fqn }),
          { concurrency: "unbounded" },
        );
      }).pipe(Effect.scoped);
      expect(rows.length).toBe(ids.length);
      expect(holds(rows, Redacted.value(stage.deployToken))).toBe(false);
      expect(holds(rows, Redacted.value(stage.limitedToken))).toBe(false);
      expect(holds(rows, "hvs.")).toBe(false);

      yield* stack.destroy();
      const gone = yield* Effect.all(
        {
          kv: bao.read(`sys/mounts/${p}-kv`, "test", Data),
          users: bao.read(`sys/mounts/${p}-ssh-user`, "test", Data),
          approle: bao.read(`sys/auth/${p}-approle`, "test", Data),
          jwt: bao.read(`sys/auth/${p}-jwt`, "test", Data),
          policy: bao.read(`sys/policies/acl/${p}-agent`, "test", Data),
        },
        { concurrency: "unbounded" },
      );
      expect(gone).toEqual({
        kv: undefined,
        users: undefined,
        approle: undefined,
        jwt: undefined,
        policy: undefined,
      });
    }),
  { timeout: 120_000 },
);

test.provider(
  "a role field changed and then removed goes back to OpenBao's default, and a change by hand is put back",
  (stack) =>
    Effect.gen(function* () {
      const { bao, issuer } = yield* fixture;
      const p = "revert";
      yield* stack.destroy();
      yield* stack.deploy(lab({ prefix: p, issuer }));

      // An empty option name would empty the list, which OpenBao reads as "any option": refused before anything changes.
      const emptyOption: unknown = yield* Effect.flip(
        stack.plan(lab({ prefix: p, issuer, userRole: { allowedCriticalOptions: [""] } })),
      );
      expect(emptyOption).toBeInstanceOf(OpenBao.InvalidOpenBaoProps);

      const changed = {
        prefix: p,
        issuer,
        appRole: { secretIdNumUses: 5, tokenBoundCidrs: ["10.20.0.0/24"] },
        jwtRole: { boundSubject: "repo:voitech/infra-as-effect", clockSkewLeeway: 60 },
        userRole: { allowedExtensions: ["permit-pty"], defaultExtensions: { "permit-pty": "" } },
      };
      const plan = yield* stack.plan(lab(changed));
      expect(actions(plan)).toEqual({ ...allNoop, agent: "update", ci: "update", owner: "update" });
      yield* stack.deploy(lab(changed));
      const read = Effect.all(
        {
          agent: bao.read(`auth/${p}-approle/role/agent`, "test", Data),
          ci: bao.read(`auth/${p}-jwt/role/ci`, "test", Data),
          owner: bao.read(`${p}-ssh-user/roles/owner`, "test", Data),
        },
        { concurrency: "unbounded" },
      );
      const set = yield* read;
      expect([
        set.agent?.["secret_id_num_uses"],
        set.agent?.["token_bound_cidrs"],
        set.ci?.["bound_subject"],
        set.ci?.["clock_skew_leeway"],
        set.owner?.["allowed_extensions"],
        set.owner?.["default_extensions"],
      ]).toEqual([
        5,
        ["10.20.0.0/24"],
        "repo:voitech/infra-as-effect",
        60,
        "permit-pty",
        { "permit-pty": "" },
      ]);

      // Removed from the props: OpenBao would keep the values, the provider writes the defaults.
      const reverted = yield* stack.plan(lab({ prefix: p, issuer }));
      expect(actions(reverted)).toEqual({
        ...allNoop,
        agent: "update",
        ci: "update",
        owner: "update",
      });
      yield* stack.deploy(lab({ prefix: p, issuer }));
      const back = yield* read;
      expect([
        back.agent?.["secret_id_num_uses"],
        back.agent?.["token_bound_cidrs"],
        back.ci?.["bound_subject"],
        back.ci?.["clock_skew_leeway"],
        back.owner?.["allowed_extensions"],
        back.owner?.["default_extensions"],
      ]).toEqual([0, [], "", 0, "", {}]);

      // By hand: the sentinel emptied (any critical option) and a field the props never name. Both are put back.
      yield* bao.write(`${p}-ssh-user/roles/owner`, "test", {
        key_type: "ca",
        allow_user_certificates: true,
        allowed_critical_options: "",
        allow_user_key_ids: true,
      });
      const drifted = yield* stack.plan(lab({ prefix: p, issuer }));
      expect(actions(drifted)).toEqual({ ...allNoop, owner: "update" });
      yield* stack.deploy(lab({ prefix: p, issuer }));
      const fixed = yield* read;
      expect(fixed.owner?.["allowed_critical_options"]).toBe(OpenBao.noCriticalOptions);
      expect(fixed.owner?.["allow_user_key_ids"]).toBe(false);
      const quiet = yield* stack.plan(lab({ prefix: p, issuer }));
      expect(actions(quiet)).toEqual(allNoop);

      // By hand: the user SSH engine disabled, its CA and role with it. Enabled again, the role is written once its
      // engine is there: its mount comes from the CA, which isn't known while the engine is being enabled.
      yield* bao.request({ method: "DELETE", path: `sys/mounts/${p}-ssh-user`, operation: "test" });
      yield* stack.deploy(lab({ prefix: p, issuer }));
      const enabled = yield* read;
      expect(enabled.owner?.["allowed_users"]).toBe("root");

      // Renamed in a forced deploy, where nothing upstream is taken as unchanged: the old roles go all the same.
      const renamedRoles = { name: "renamed" };
      yield* stack.deploy(
        lab({
          prefix: p,
          issuer,
          userRole: renamedRoles,
          appRole: renamedRoles,
          jwtRole: renamedRoles,
        }),
        { force: true },
      );
      const renamed = yield* Effect.all(
        {
          ssh: bao.read(`${p}-ssh-user/roles/owner`, "test", Data),
          sshAfter: bao.read(`${p}-ssh-user/roles/renamed`, "test", Data),
          app: bao.read(`auth/${p}-approle/role/agent`, "test", Data),
          appAfter: bao.read(`auth/${p}-approle/role/renamed`, "test", Data),
          jwt: bao.read(`auth/${p}-jwt/role/ci`, "test", Data),
          jwtAfter: bao.read(`auth/${p}-jwt/role/renamed`, "test", Data),
        },
        { concurrency: "unbounded" },
      );
      expect(renamed.ssh).toBeUndefined();
      expect(renamed.sshAfter?.["allowed_users"]).toBe("root");
      expect(renamed.app).toBeUndefined();
      expect(renamed.appAfter?.["token_type"]).toBe("batch");
      expect(renamed.jwt).toBeUndefined();
      expect(renamed.jwtAfter?.["token_type"]).toBe("batch");

      // By hand: the engines the roles live on disabled, and the roles renamed in the same deploy. Their mounts aren't
      // known until the engines are enabled again, but their names are: each role is replaced, not updated.
      yield* Effect.forEach(
        [`sys/mounts/${p}-ssh-user`, `sys/auth/${p}-approle`, `sys/auth/${p}-jwt`],
        (path) => bao.request({ method: "DELETE", path, operation: "test" }),
        { concurrency: "unbounded", discard: true },
      );
      const movedRoles = { name: "moved" };
      const moving = lab({
        prefix: p,
        issuer,
        userRole: movedRoles,
        appRole: movedRoles,
        jwtRole: movedRoles,
      });
      const movingPlan = yield* stack.plan(moving).pipe(Effect.map(actions));
      expect([movingPlan["owner"], movingPlan["agent"], movingPlan["ci"]]).toEqual([
        "replace",
        "replace",
        "replace",
      ]);
      yield* stack.deploy(moving);
      const movedBack = yield* Effect.all(
        {
          ssh: bao.read(`${p}-ssh-user/roles/moved`, "test", Data),
          app: bao.read(`auth/${p}-approle/role/moved`, "test", Data),
          jwt: bao.read(`auth/${p}-jwt/role/moved`, "test", Data),
        },
        { concurrency: "unbounded" },
      );
      expect(movedBack.ssh?.["allowed_users"]).toBe("root");
      expect(movedBack.app?.["token_type"]).toBe("batch");
      expect(movedBack.jwt?.["token_type"]).toBe("batch");

      // The AppRole method's description known only as the deploy runs, and the role's local secret IDs turned on:
      // the method is still seen in the plan, so the role is made again rather than left as it was.
      const local = lab({
        prefix: p,
        issuer,
        userRole: movedRoles,
        appRole: { ...movedRoles, localSecretIds: true },
        jwtRole: movedRoles,
        describeApprole: true,
      });
      const localPlan = yield* stack.plan(local).pipe(Effect.map(actions));
      expect([localPlan["approle"], localPlan["agent"]]).toEqual(["update", "replace"]);
      yield* stack.deploy(local);
      const localRole = yield* bao.read(`auth/${p}-approle/role/moved`, "test", Data);
      expect(localRole?.["local_secret_ids"]).toBe(true);

      // Its role ID changed by hand: the plan sees it, and the deploy hands on the new one.
      yield* bao.write(`auth/${p}-approle/role/moved/role-id`, "test", { role_id: `${p}-by-hand` });
      const rekeyed = yield* stack.plan(local).pipe(Effect.map(actions));
      expect(rekeyed["agent"]).toBe("update");
      const redeployed = yield* stack.deploy(local);
      expect(redeployed.roleId).toBe(`${p}-by-hand`);
      yield* stack.destroy();
    }),
  { timeout: 120_000 },
);

test.provider(
  "a CA survives redeploys unchanged, no deploy removes it by itself, and one without state takes it over, never made again",
  (stack) =>
    Effect.gen(function* () {
      const { bao, issuer } = yield* fixture;
      const p = "ca";
      const issuers = Effect.all(
        [bao.list(`${p}-ssh-user/issuers`, "test"), bao.list(`${p}-ssh-host/issuers`, "test")],
        { concurrency: 2 },
      );
      yield* stack.destroy();
      const first = yield* stack.deploy(lab({ prefix: p, issuer, removal: "default" }));
      const made = yield* issuers;
      expect(Arr.map(made, (keys) => keys.length)).toEqual([1, 1]);

      // Other changes, deployed twice: the CAs stay as they are.
      const changed = {
        prefix: p,
        issuer,
        removal: "default",
        appRole: { tokenTtl: 120 },
      } as const;
      const second = yield* stack.deploy(lab(changed));
      const third = yield* stack.deploy(lab(changed));
      expect([second.userCa, second.hostCa, third.userCa, third.hostCa]).toEqual([
        first.userCa,
        first.hostCa,
        first.userCa,
        first.hostCa,
      ]);
      const kept = yield* issuers;
      expect(kept).toEqual(made);

      // Removing the stack is refused, whole.
      const refused: unknown = yield* Effect.flip(stack.destroy());
      expect(refused).toBeInstanceOf(RemovalPolicy.ProtectedResource);

      // The state is lost; the engines and CAs stay, what trusts them keeps working.
      yield* stack.deploy(lab({ ...changed, removal: "retain" }));
      yield* stack.destroy();
      const after = yield* issuers;
      expect(after).toEqual(made);

      // A stack without state finds the CAs: someone else's until adopted, then the same keys.
      const unadopted: unknown = yield* Effect.flip(
        stack.deploy(lab({ prefix: p, issuer, removal: "default" })),
      );
      expect(unadopted).toBeInstanceOf(OwnedBySomeoneElse);
      const adopted = yield* stack.deploy(
        lab({ prefix: p, issuer, removal: "default" }).pipe(adopt(true)),
      );
      expect([adopted.userCa, adopted.hostCa]).toEqual([first.userCa, first.hostCa]);
      const still = yield* issuers;
      expect(still).toEqual(made);

      // Destroyed on purpose: now the CAs and their engines go.
      yield* stack.deploy(lab({ prefix: p, issuer }));
      yield* stack.destroy();
      const engine = yield* bao.read(`sys/mounts/${p}-ssh-user`, "test", Data);
      expect(engine).toBeUndefined();
    }),
  { timeout: 120_000 },
);

test.provider(
  "a read the token may not make fails the plan and the deploy, and nothing is deleted or made",
  (stack) =>
    Effect.gen(function* () {
      const { bao, issuer, current, stage } = yield* fixture;
      const p = "forbidden";
      yield* stack.destroy();
      yield* stack.deploy(lab({ prefix: p, issuer }));

      yield* Ref.set(current, stage.limitedToken);
      const plan: unknown = yield* Effect.flip(stack.plan(lab({ prefix: p, issuer })));
      expect(plan).toBeInstanceOf(OpenBao.OpenBaoForbidden);
      const deploy: unknown = yield* Effect.flip(stack.deploy(lab({ prefix: p, issuer })));
      expect(deploy).toBeInstanceOf(OpenBao.OpenBaoForbidden);
      yield* Ref.set(current, stage.deployToken);

      // Everything is where it was: nothing was taken for missing, so nothing was made again or deleted.
      const there = yield* Effect.all(
        [
          bao.read(`sys/mounts/${p}-kv`, "test", Data),
          bao.read(`sys/auth/${p}-approle`, "test", Data),
          bao.read(`auth/${p}-approle/role/agent`, "test", Data),
          bao.read(`sys/policies/acl/${p}-agent`, "test", Data),
        ],
        { concurrency: "unbounded" },
      );
      expect(Arr.every(there, (found) => found !== undefined)).toBe(true);
      const again = yield* stack.plan(lab({ prefix: p, issuer }));
      expect(actions(again)).toEqual(allNoop);
      yield* stack.destroy();
    }),
  { timeout: 120_000 },
);

test.provider(
  "a dev guest that trusts OpenBao's user CA takes an OpenBao-signed login, Host deploys over it, and a local CA's login is refused",
  (stack) =>
    Effect.gen(function* () {
      const { bao, issuer } = yield* fixture;
      const p = "e2e";
      yield* stack.destroy();
      yield* stack.deploy(lab({ prefix: p, issuer }));

      const openBao = yield* CertificateAuthority.makeOpenBao({
        user: { mount: `${p}-ssh-user`, role: "owner" },
        host: { mount: `${p}-ssh-host`, role: "hosts" },
      }).pipe(Effect.provideService(OpenBao.OpenBaoClient, bao));
      const devStage = yield* Dev.make({ name: "openbao", guests: 1 }).pipe(
        Effect.provideService(CertificateAuthority, openBao),
      );
      const guest = yield* Effect.fromOption(Arr.get(devStage.guests, 0));

      // Signed by OpenBao, for root: in, and the host's certificate (OpenBao's host CA) is trusted.
      const identity = yield* makeIdentity({ principals: ["root"], validity: "10 minutes" }).pipe(
        Effect.provideService(CertificateAuthority, openBao),
      );
      const login: Options = { identity, knownHosts: devStage.knownHosts, user: "root" };
      const ssh = yield* SshClient.make(login);
      const who = yield* ssh.run(guest.address, "id -un");
      expect(Str.trim(who)).toBe("root");

      // Signed by a local CA the guest does not trust: refused.
      const local = yield* CertificateAuthority.makeLocal;
      const stranger = yield* makeIdentity({ principals: ["root"], validity: "10 minutes" }).pipe(
        Effect.provideService(CertificateAuthority, local),
      );
      const strangerSsh = yield* SshClient.make({ ...login, identity: stranger });
      const refused = yield* Effect.flip(strangerSsh.run(guest.address, "id -un"));
      expect(refused).toBeInstanceOf(SshConnectionError);
      expect(String(refused)).toContain("Permission denied (publickey)");

      // The guest and the login outlive this test (the file's scope): the next one deploys over them.
      yield* Deferred.succeed(hostLogin, login);
      yield* Deferred.succeed(hostAddress, guest.address);
      yield* stack.destroy();
    }),
  { timeout: 300_000 },
);

overSsh.test.provider(
  "Host deploys over the OpenBao-signed login of the test before",
  (stack) =>
    Effect.gen(function* () {
      const address = yield* Deferred.await(hostAddress);
      yield* stack.destroy();
      const file = Host.File("signed", {
        host: address,
        path: "/srv/signed",
        content: "openbao\n",
      });
      yield* stack.deploy(file);
      const again = yield* stack.plan(file);
      expect(actions(again)).toEqual({ signed: "noop" });
      yield* stack.destroy();
      const login = yield* Deferred.await(hostLogin);
      const ssh = yield* SshClient.make(login);
      const left = yield* ssh.exec(address, "[ -e /srv/signed ]");
      expect(left.exitCode).toBe(1);
    }),
  { timeout: 300_000 },
);
