import * as Docker from "@alchemy.run/docker";
import type { Input } from "alchemy/Input";
import * as Namespace from "alchemy/Namespace";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Data from "../Backups/Data.ts";
import * as Restic from "../Backups/Restic.ts";
import { quote, SshClient } from "../lib/Ssh/SshClient.ts";
import * as Host from "../providers/Host/index.ts";
import * as OpenBaoApi from "../providers/OpenBao/index.ts";
import { directory, type PinnedImage, pinnedImage, secretFiles, type Target } from "../Target.ts";

/** The version the lab runs (infra-as-script's services/openbao/versions.yml), pinned by digest. */
export const openBaoImage: PinnedImage = {
  name: "quay.io/openbao/openbao",
  tag: "2.7.4@sha256:6e7c059d654591ae0bc342e9d86d7f8e8c63ecc3353d1b7ea9087da302969908",
};

/** Where it listens in its container: plain HTTP, for Traefik and the target itself. */
const internalPort = 8200;
const configPath = "/openbao/config";
/** Its integrated storage (raft), in the data volume. */
const dataPath = "/openbao/file";
/** The file the role ID of the backup's login is in, in the component's directory (`backupLogin`). */
const roleIdFile = "backup-role-id";

export interface OpenBaoServerProps {
  readonly target: Target;
  /**
   * The static seal key (`openssl rand -base64 32`): OpenBao opens itself with it at every start. It is a file next to
   * the data on the target (docs/decisions.md), and the only key to the data and its snapshots: losing it loses
   * them.
   */
  readonly sealKey: Input<Redacted.Redacted>;
  /** Its address for clients, its `api_addr`, e.g. `https://bao.lab.example.com`. */
  readonly apiAddress: string;
  /**
   * Its data's backup: the restic client on the target, which backs up a raft snapshot taken with the backup's login
   * (`backupLogin`), or why it needs none.
   */
  readonly backup: Restic.Client | Data.Exempt;
  /**
   * The container's name, also its host name on `network` for Traefik.
   * @default "openbao"
   */
  readonly name?: string;
  /** A port of the target to publish its plain HTTP API on, for stages without Traefik in front. @default none */
  readonly publish?: number;
  /**
   * Its directory on the target (its settings; the backup login's role ID). Its secret folder is `<directory>-secrets`.
   * @default "/opt/openbao"
   */
  readonly directory?: string;
}

/** OpenBao's whole configuration: nothing secret (the seal key is a file). */
const renderSettings = (
  nodeId: string,
  apiAddress: string,
) => `# Managed by infra-as-effect (src/Secrets/OpenBao.ts).
# Opens itself at every start with the key in the seal file, so a restart of the container or the machine needs
# nobody. The key sits next to the data (docs/decisions.md). A new key needs a new ID and the old one as previous_key.
seal "static" {
  current_key_id = "seal-1"
  current_key    = "file:///run/secrets/seal_key"
}

storage "raft" {
  path    = "${dataPath}"
  node_id = "${nodeId}"
}

# Plain HTTP: Traefik terminates TLS.
listener "tcp" {
  address     = "0.0.0.0:${internalPort}"
  tls_disable = true
}

api_addr     = "${apiAddress}"
cluster_addr = "https://127.0.0.1:8201"
# Recommended with integrated storage; locking memory would also need the IPC_LOCK capability.
disable_mlock = true
ui            = true
`;

/**
 * The backup's dump: a raft snapshot, the one consistent copy of the data while OpenBao runs. It logs in with the
 * backup's role ID, which AppRole takes only from the container's own loopback address (`backupLogin`), so only
 * root on the target, which holds the seal key and the data already, can take one. Each run saves to a file of its
 * own in the container, removed when it ends, and copies it out only once the save has succeeded.
 */
export const snapshotDump = ({
  container,
  directory: path,
}: {
  readonly container: string;
  readonly directory: string;
}) =>
  `role=$(cat ${quote(`${path}/${roleIdFile}`)})
docker exec ${quote(container)} sh -c 'set -e
snap=$(mktemp)
trap "rm -f $snap" EXIT
export BAO_ADDR=http://127.0.0.1:${internalPort}
BAO_TOKEN=$(bao write -field=token auth/"$1"/login role_id="$2")
export BAO_TOKEN
bao operator raft snapshot save "$snap" >/dev/null
cat "$snap"' sh "$(cat ${quote(`${path}/backup-mount`)})" "$role" > "$DUMP/openbao.snap"`;

/**
 * OpenBao on `target`, one node with integrated storage, opened at every start by a static seal key. It comes up
 * alone, uninitialised the first time: `initialize` makes the root token, and `restoreSnapshot` puts a backup
 * back. Returns the container, its Docker network (Traefik joins it) and its address there.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const OpenBaoServer = (id: string, props: OpenBaoServerProps) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const { target } = props;
      const name = props.name ?? "openbao";
      const path = props.directory ?? "/opt/openbao";

      const dir = yield* directory("directory", target, path);
      const settings = yield* Host.File("settings", {
        host: dir.host,
        path: `${path}/openbao.hcl`,
        content: renderSettings(name, props.apiAddress),
      });
      const files = yield* secretFiles("secret-files", target, `${path}-secrets`, {
        seal_key: props.sealKey,
      });
      const loaded = yield* pinnedImage("image", openBaoImage, target);
      const network = yield* Docker.Network("network", { context: target.context });
      const data = yield* Data.volume("data", {
        target,
        backup:
          "kind" in props.backup
            ? props.backup
            : Data.backedUp({
                client: props.backup,
                dump: snapshotDump({ container: name, directory: path }),
              }),
      });
      const container = yield* Docker.Container("container", {
        context: target.context,
        name,
        image: loaded,
        command: ["server", `-config=${configPath}/openbao.hcl`],
        networks: [{ name: network.name }],
        ...(props.publish === undefined
          ? {}
          : { ports: [{ external: props.publish, internal: internalPort }] }),
        volumes: [
          { hostPath: path, containerPath: configPath, readOnly: true },
          { hostPath: data.volume.name, containerPath: dataPath },
          ...files.volumes,
        ],
        labels: {
          // Read at start only: a file written again (also one put back after a change on the host) replaces the
          // container.
          "infra-as-effect.settings-revision": settings.revision,
          ...files.labels,
        },
        healthcheck: {
          // Healthy once the API answers, sealed or uninitialised too: those are for `initialize` and the operator.
          cmd: [
            "CMD",
            "wget",
            "-q",
            "-O",
            "/dev/null",
            `http://127.0.0.1:${internalPort}/v1/sys/health?standbyok=true&sealedcode=200&uninitcode=200`,
          ],
          interval: "10 seconds",
          timeout: "5 seconds",
          startPeriod: "30 seconds",
          startInterval: "2 seconds",
        },
        restart: "unless-stopped",
        dnsSearch: ["."],
        start: true,
      });
      return {
        container,
        data,
        /** Its Docker network on the target: Traefik joins it to reach `url`. */
        network: network.name,
        /** Its plain HTTP API on `network`. */
        url: `http://${name}:${internalPort}`,
        /** Its directory on the target, where `backupLogin` writes. */
        directory: path,
        host: dir.host,
      };
    }),
  );

export interface BackupLoginProps {
  /** The server, as `OpenBaoServer` returns it. */
  readonly server: { readonly directory: string; readonly host: Input<string> };
  /** An AppRole auth method's path (`OpenBao.AuthMethod`). */
  readonly mount: Input<string>;
  /** @default "openbao-backup" */
  readonly name?: string;
}

/**
 * The login the server's backup takes its raft snapshots with: a policy that reads snapshots only, and an AppRole
 * role without a secret ID that logs in only from the container's own loopback address. Its role ID is written next
 * to the server's settings. Declared after OpenBao is initialised, in a stack that reaches it; until then the
 * backup's dump fails, and with it the backup, which alerts.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const BackupLogin = (id: string, props: BackupLoginProps) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const name = props.name ?? "openbao-backup";
      const policy = yield* OpenBaoApi.Policy("policy", {
        name,
        policy: `path "sys/storage/raft/snapshot" { capabilities = ["read"] }\n`,
      });
      const role = yield* OpenBaoApi.AppRole("role", {
        mount: props.mount,
        name,
        bindSecretId: false,
        secretIdBoundCidrs: ["127.0.0.1/32"],
        tokenBoundCidrs: ["127.0.0.1/32"],
        tokenPolicies: [policy.name],
        tokenNoDefaultPolicy: true,
        tokenType: "batch",
        tokenTtl: 300,
      });
      const path = props.server.directory;
      yield* Host.File("mount", {
        host: props.server.host,
        path: `${path}/backup-mount`,
        content: role.mount,
        mode: "0600",
      });
      yield* Host.File("role-id", {
        host: props.server.host,
        path: `${path}/${roleIdFile}`,
        content: role.roleId,
        mode: "0600",
      });
      return { role };
    }),
  );

/** OpenBao answered something `initialize` or `restoreSnapshot` can't use. */
export class OpenBaoServerError extends Schema.TaggedError<
  OpenBaoServerError,
  { readonly brand: unique symbol }
>()("OpenBaoServerError", {
  host: Schema.String,
  message: Schema.String,
}) {}

const InitAnswer = Schema.Struct({
  root_token: Schema.String,
  recovery_keys_b64: Schema.Array(Schema.String),
});

/** Runs `script` with `stdin` in the server's container, on its target, as root there. */
const inContainer = (
  server: { readonly host: string; readonly name: string },
  script: string,
  stdin: string,
) =>
  Effect.gen(function* () {
    const ssh = yield* SshClient;
    return yield* ssh.run(
      server.host,
      `docker exec -i ${quote(server.name)} sh -c ${quote(`set -e\nexport BAO_ADDR=http://127.0.0.1:${internalPort}\n${script}`)}`,
      { stdin },
    );
  });

/**
 * Initialises a new OpenBao (one recovery key, as the static seal allows), on its target over SSH, never through its
 * plain HTTP API. Returns the root token and the recovery key; nothing else keeps them.
 */
export const initialize = Effect.fn("OpenBaoServer.initialize")(function* (server: {
  readonly host: string;
  readonly name: string;
}) {
  const answer = yield* inContainer(
    server,
    "bao operator init -format=json -recovery-shares=1 -recovery-threshold=1",
    "",
  );
  const parsed = yield* Schema.decodeEffect(Schema.fromJsonString(InitAnswer))(answer).pipe(
    Effect.mapError(() =>
      OpenBaoServerError.make({ host: server.host, message: "init answered no root token" }),
    ),
  );
  const [recoveryKey] = parsed.recovery_keys_b64;
  if (recoveryKey === undefined) {
    return yield* OpenBaoServerError.make({
      host: server.host,
      message: "init answered no recovery key",
    });
  }
  return { rootToken: Redacted.make(parsed.root_token), recoveryKey: Redacted.make(recoveryKey) };
});

/**
 * Replaces everything the server holds with the raft snapshot at `snapshot`, a file on its target (a restored
 * backup's `openbao.snap`), taken under the same seal key: OpenBao refuses one its seal cannot open. `token` is a root
 * token of the server as it runs now (`initialize`'s, for a new one); afterwards the snapshot's tokens hold. OpenBao
 * answers before it has applied the snapshot: check the restored data before relying on it.
 */
export const restoreSnapshot = Effect.fn("OpenBaoServer.restoreSnapshot")(function* (
  server: { readonly host: string; readonly name: string },
  options: { readonly snapshot: string; readonly token: Redacted.Redacted },
) {
  const ssh = yield* SshClient;
  const container = quote(server.name);
  const restore = `set -e
export BAO_ADDR=http://127.0.0.1:${internalPort}
read -r BAO_TOKEN
export BAO_TOKEN
bao operator raft snapshot restore /tmp/restore.snap`;
  // `docker cp` makes the copy root's, which OpenBao's own user may not remove from /tmp: root removes it after,
  // whether the restore succeeded or OpenBao refused it.
  yield* ssh.run(
    server.host,
    `docker cp ${quote(options.snapshot)} ${quote(`${server.name}:/tmp/restore.snap`)} || exit 1
status=0
docker exec -i ${container} sh -c ${quote(restore)} || status=$?
cleanup=0
docker exec --user 0 ${container} rm -f /tmp/restore.snap || cleanup=$?
[ "$status" -ne 0 ] || status=$cleanup
exit $status`,
    { stdin: `${Redacted.value(options.token)}\n` },
  );
});

const Status = Schema.fromJsonString(Schema.Struct({ initialized: Schema.Boolean }));

/**
 * Opens a server that has just come up and puts its data back from its newest backup, `job`'s, whose root token is
 * `rootToken`. A server that already takes that token is restored: nothing to do, so a run that stopped later goes on
 * from here.
 */
export const openFromBackup = Effect.fn("OpenBaoServer.openFromBackup")(function* (options: {
  readonly server: { readonly host: string; readonly name: string };
  readonly job: Parameters<typeof Restic.restore>[0];
  readonly rootToken: Redacted.Redacted;
}) {
  const { server, job, rootToken } = options;
  const ssh = yield* SshClient;
  /** Fails unless the server is open and the backup's root token holds. */
  const holds = inContainer(
    server,
    "read -r BAO_TOKEN\nexport BAO_TOKEN\nbao token lookup >/dev/null",
    `${Redacted.value(rootToken)}\n`,
  );
  // `bao status` exits 2 for a server that is sealed, as an uninitialised one is.
  const status = yield* inContainer(server, "bao status -format=json || [ $? -eq 2 ]", "").pipe(
    Effect.flatMap(Schema.decodeEffect(Status)),
  );
  if (status.initialized) {
    yield* holds.pipe(
      Effect.catchTag("RemoteCommandError", (error) =>
        OpenBaoServerError.make({
          host: server.host,
          message: `it is initialised, but refuses the backup's root token: ${Str.trim(error.stderr)}. If an earlier run stopped while restoring, remove its container ${server.name} and its data volume, then run again`,
        }),
      ),
    );
    return;
  }
  // The backup first: without a good one nothing is initialised, and the run can be repeated.
  const into = `/var/tmp/restore-${job.name}`;
  yield* ssh.run(job.host, `rm -rf ${quote(into)}`);
  yield* Effect.gen(function* () {
    yield* Restic.restore(job, { snapshot: "latest", into });
    const { rootToken: temporary } = yield* initialize(server);
    yield* restoreSnapshot(server, { snapshot: `${into}/openbao.snap`, token: temporary });
  }).pipe(Effect.ensuring(ssh.run(job.host, `rm -rf ${quote(into)}`).pipe(Effect.ignore)));
  // Until it has applied the snapshot, for five minutes, or its container has ended.
  yield* holds.pipe(
    Effect.retry({
      schedule: Schedule.spaced("2 seconds"),
      times: 150,
      while: (error) => !/is not running|No such container/.test(error.message),
    }),
  );
});

const Token = Schema.Struct({ auth: Schema.Struct({ client_token: Schema.String }) });

/** The token the stacks deploy with: the deploy policy, written first, for `ttl`. Needs a root token. */
export const deployToken = Effect.fn("OpenBaoServer.deployToken")(function* (ttl: string) {
  const bao = yield* OpenBaoApi.OpenBaoClient;
  yield* bao.write(
    "sys/policies/acl/deploy",
    "writing the deploy policy",
    { policy: OpenBaoApi.deployPolicy },
    "PUT",
  );
  const made = yield* bao.request({
    method: "POST",
    path: "auth/token/create-orphan",
    operation: "making the deploy token",
    body: { policies: ["deploy"], ttl },
  });
  const token = yield* Schema.decodeUnknownEffect(Token)(made);
  return Redacted.make(token.auth.client_token);
});
