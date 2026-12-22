import * as Docker from "@alchemy.run/docker";
import type { Input } from "alchemy/Input";
import * as Namespace from "alchemy/Namespace";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Data from "../Backups/Data.ts";
import type * as Restic from "../Backups/Restic.ts";
import { quote } from "../lib/Ssh/SshClient.ts";
import type { Connection } from "../providers/Forgejo/Client.ts";
import { Instance } from "../providers/Forgejo/Instance.ts";
import * as Host from "../providers/Host/index.ts";
import * as OpenBao from "../providers/OpenBao/index.ts";
import {
  directory,
  type PinnedImage,
  pinnedImage,
  secretFiles,
  type Target,
  type Value,
} from "../Target.ts";

/** The rootless image. */
export const forgejoImage: PinnedImage = {
  name: "data.forgejo.org/forgejo/forgejo",
  tag: "17.0.4-rootless@sha256:c983feb402213102f5e07dc75df515722ec6f43dc4bef2416cee34d49a699cf7",
};

/** Where it listens in its container. */
const internalPort = 3000;
/** Its settings and start script on the target, mounted read only. */
const configPath = "/etc/forgejo";
/** Its secret files (`secretFiles`). */
const secretsPath = "/run/secrets";

export interface ForgejoTls {
  /** Forgejo's certificate (PEM, with its intermediates), for the name in `url` and `direct`. */
  readonly certificate: Value<string>;
  /** Its private key (PEM). */
  readonly key: Value<Redacted.Redacted>;
  /** The CA that signed it (PEM): what runners and OpenBao trust for Forgejo. */
  readonly ca: string;
}

export interface ForgejoProps {
  readonly target: Target;
  /**
   * Its address for people, Git and jobs: `https://<name>[:<port>]/`, its `ROOT_URL`. It is also in every job token
   * Forgejo signs (`iss`).
   */
  readonly url: string;
  /**
   * Where Forgejo itself serves, when a proxy is in front of `url`: `https://<name or address>[:<port>]/`. The deploys,
   * runners and OpenBao reach it there. Its port is published on the target.
   * @default url
   */
  readonly direct?: string;
  readonly tls: ForgejoTls;
  /**
   * The kv-v2 engine and path in OpenBao its secrets are kept at, e.g. `{ mount: kv.path, path: "services/forgejo" }`:
   * the engine's own output, so the secrets wait for it.
   */
  readonly secrets: { readonly mount: Input<string>; readonly path: string };
  /**
   * The site administrator the deploy logs in as, its password from OpenBao. An account nobody adds a second factor
   * to: Forgejo then refuses its password on the API. The owner's own account is another one.
   */
  readonly admin: { readonly username: string; readonly email: string };
  /**
   * Its data (repositories, the SQLite database): the restic client on the target, which backs up a copy taken while
   * Forgejo is paused (`dataDump`), or why it needs none.
   */
  readonly backup: Restic.Client | Data.Exempt;
  /**
   * Its container's name, by which the backup's dump finds it.
   * @default "forgejo"
   */
  readonly name?: string;
  /**
   * Its directory on the target (app.ini, the start script, the certificate).
   * @default "/opt/forgejo"
   */
  readonly directory?: string;
}

/** Where the data volume is in the container. */
export const dataPath = "/var/lib/gitea";

/**
 * The backup's dump: the data volume as a tar (`forgejo.tar`), taken while the container is paused, so the SQLite
 * database and the repositories are copied as one moment, as after a power cut, which SQLite recovers from. A restore
 * unpacks it into an empty volume before Forgejo starts. The pause lasts as long as the copy.
 */
export const dataDump = ({ container }: { readonly container: string }) => {
  const name = quote(container);
  return `source=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "${dataPath}"}}{{.Source}}{{end}}{{end}}' ${name})
[ -n "$source" ] || { echo "no ${dataPath} volume in ${container}" >&2; exit 1; }
docker pause ${name} >/dev/null
status=0
tar -C "$source" -cf "$DUMP/forgejo.tar" . || status=$?
docker unpause ${name} >/dev/null
exit $status`;
};

/** The parts of `url` Forgejo's settings need, or why it can't be its address. */
export class InvalidForgejoUrl extends Schema.TaggedError<
  InvalidForgejoUrl,
  { readonly brand: unique symbol }
>()("InvalidForgejoUrl", {
  url: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `Forgejo's url ${this.url}: ${this.reason}`;
  }
}

const parseUrl = (url: string) =>
  Effect.gen(function* () {
    const parsed = URL.parse(url);
    if (parsed === null || parsed.protocol !== "https:") {
      return yield* InvalidForgejoUrl.make({ url, reason: "not an https:// URL" });
    }
    if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") {
      return yield* InvalidForgejoUrl.make({
        url,
        reason: "Forgejo is served at the root: end it with the host and port, and a slash",
      });
    }
    return {
      host: parsed.hostname,
      port: parsed.port === "" ? 443 : Number(parsed.port),
      url: parsed.href,
    };
  });

/** app.ini: every setting, nothing secret (those are files, by `file:` URIs). */
const renderSettings = (
  url: string,
  host: string,
) => `; Managed by infra-as-effect (src/Git/Forgejo.ts). Read only: a setting changed in the
; web UI or by hand doesn't survive a restart. The secrets are not here: they are files in ${secretsPath}.
APP_NAME = Forgejo
RUN_USER = git
RUN_MODE = prod
WORK_PATH = /var/lib/gitea

[server]
PROTOCOL = https
DOMAIN = ${host}
ROOT_URL = ${url}
HTTP_PORT = ${internalPort}
CERT_FILE = ${configPath}/tls.pem
KEY_FILE = ${secretsPath}/tls.key
APP_DATA_PATH = /var/lib/gitea
; Git over HTTPS only.
DISABLE_SSH = true
START_SSH_SERVER = false
LFS_START_SERVER = false

[database]
DB_TYPE = sqlite3
PATH = /var/lib/gitea/data/gitea.db

[repository]
ROOT = /var/lib/gitea/git/repositories
DEFAULT_PRIVATE = private

[repository.local]
LOCAL_COPY_PATH = /tmp/gitea/local-repo

[repository.upload]
TEMP_PATH = /tmp/gitea/uploads

[session]
PROVIDER_CONFIG = /var/lib/gitea/data/sessions

[picture]
AVATAR_UPLOAD_PATH = /var/lib/gitea/data/avatars
REPOSITORY_AVATAR_UPLOAD_PATH = /var/lib/gitea/data/repo-avatars

[attachment]
PATH = /var/lib/gitea/data/attachments

[lfs]
PATH = /var/lib/gitea/git/lfs

[log]
ROOT_PATH = /var/lib/gitea/data/log

[security]
; No setup page: the start script makes the administrator.
INSTALL_LOCK = true
SECRET_KEY_URI = file:${secretsPath}/secret_key
INTERNAL_TOKEN_URI = file:${secretsPath}/internal_token

[service]
DISABLE_REGISTRATION = true
; Nothing is visible without logging in (the job tokens' keys still are: OpenBao reads them).
REQUIRE_SIGNIN_VIEW = true

[oauth2]
; Forgejo as a login provider for other apps: not used. Forgejo wants the secret anyway.
ENABLED = false
JWT_SECRET_URI = file:${secretsPath}/jwt_secret

[actions]
ENABLED = true
`;

/**
 * Makes the administrator or sets its password (Forgejo's CLI takes it only as an argument), and starts Forgejo.
 */
const startScript = `#!/bin/sh
# Managed by infra-as-effect (src/Git/Forgejo.ts): Forgejo's start, the administrator's password from its file.
set -eu
umask 077
config=${configPath}/app.ini
FORGEJO_ADMIN_PASSWORD=$(cat ${secretsPath}/admin_password)
mkdir -p /var/lib/gitea/git /var/lib/gitea/custom /tmp/gitea
forgejo --config "$config" migrate
# The list's columns: ID, Username, Email, ...
if forgejo --config "$config" admin user list | awk 'NR > 1 { print $2 }' | grep -qxF "$FORGEJO_ADMIN_USERNAME"; then
  forgejo --config "$config" admin user change-password --username "$FORGEJO_ADMIN_USERNAME" \\
    --password "$FORGEJO_ADMIN_PASSWORD" --must-change-password=false
else
  forgejo --config "$config" admin user create --admin --username "$FORGEJO_ADMIN_USERNAME" \\
    --email "$FORGEJO_ADMIN_EMAIL" --password "$FORGEJO_ADMIN_PASSWORD" --must-change-password=false
fi
unset FORGEJO_ADMIN_PASSWORD
exec forgejo --config "$config" web
`;

/**
 * Forgejo with SQLite on `target`, serving its own TLS on `direct`'s port so runners and OpenBao reach it without
 * Traefik. Returns the container, the `connection` the Forgejo resources take, and what OpenBao needs for CI logins.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const Forgejo = (id: string, props: ForgejoProps) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const { target, tls, admin } = props;
      const { host, url } = yield* parseUrl(props.url);
      const direct = yield* parseUrl(props.direct ?? props.url);
      const path = props.directory ?? "/opt/forgejo";

      const secrets = yield* OpenBao.GeneratedSecret("secrets", {
        mount: props.secrets.mount,
        path: props.secrets.path,
        keys: {
          secretKey: {},
          internalToken: {},
          // Forgejo takes only 32 bytes in base64url here.
          jwtSecret: { encoding: "base64url" },
          adminPassword: {},
        },
      });

      const dir = yield* directory("directory", target, path);
      const settings = yield* Host.File("settings", {
        host: dir.host,
        path: `${path}/app.ini`,
        content: renderSettings(url, host),
      });
      const start = yield* Host.File("start", {
        host: dir.host,
        path: `${path}/start.sh`,
        content: startScript,
        mode: "0755",
      });
      const certificate = yield* Host.File("certificate", {
        host: dir.host,
        path: `${path}/tls.pem`,
        content: tls.certificate,
      });

      const loaded = yield* pinnedImage("image", forgejoImage, target);
      const network = yield* Docker.Network("network", { context: target.context });
      const name = props.name ?? "forgejo";
      const data = yield* Data.volume("data", {
        target,
        backup:
          "kind" in props.backup
            ? props.backup
            : Data.backedUp({ client: props.backup, dump: dataDump({ container: name }) }),
      });

      // Every key listed has a value once the secret is deployed (GeneratedSecret's reconcile checks it).
      const value = (key: string) =>
        secrets.values.pipe(
          Output.mapEffect((values) =>
            Effect.fromOption(Record.get(values, key)).pipe(Effect.orDie),
          ),
        );
      const files = yield* secretFiles("secret-files", target, `${path}-secrets`, {
        secret_key: value("secretKey"),
        internal_token: value("internalToken"),
        jwt_secret: value("jwtSecret"),
        admin_password: value("adminPassword"),
        "tls.key": tls.key,
      });
      const container = yield* Docker.Container("container", {
        context: target.context,
        name,
        image: loaded,
        entrypoint: "/usr/bin/dumb-init",
        command: ["--", `${configPath}/start.sh`],
        environment: {
          FORGEJO_ADMIN_USERNAME: admin.username,
          FORGEJO_ADMIN_EMAIL: admin.email,
        },
        networks: [{ name: network.name }],
        ports: [{ external: direct.port, internal: internalPort }],
        volumes: [
          { hostPath: path, containerPath: configPath, readOnly: true },
          { hostPath: data.volume.name, containerPath: dataPath },
          ...files.volumes,
        ],
        labels: {
          // Each is read at start only: a file written again (also one put back after a change on the host) replaces
          // the container.
          "infra-as-effect.settings-revision": settings.revision,
          "infra-as-effect.start-revision": start.revision,
          "infra-as-effect.certificate-revision": certificate.revision,
          ...files.labels,
        },
        healthcheck: {
          // Its own certificate is for `url`'s name, not the loopback address.
          cmd: [
            "CMD",
            "curl",
            "-fsSk",
            "-o",
            "/dev/null",
            `https://127.0.0.1:${internalPort}/api/healthz`,
          ],
          interval: "10 seconds",
          timeout: "5 seconds",
          startPeriod: "60 seconds",
          startInterval: "2 seconds",
        },
        restart: "unless-stopped",
        noNewPrivileges: true,
        dnsSearch: ["."],
        start: true,
      });

      const login = (password: Redacted.Redacted): Connection => ({
        url: direct.url,
        username: admin.username,
        password,
        ca: tls.ca,
      });
      // Waits for each new container until Forgejo answers.
      const up = yield* Instance("up", {
        forgejo: Output.all(container.name, value("adminPassword")).pipe(
          Output.map(([, password]) => login(password)),
        ),
        rootUrl: url,
        revision: container.id,
      });
      // After `up`: the Forgejo resources fail when Forgejo doesn't answer (after the client's few retries), so they
      // wait for it here.
      const connection = Output.all(up.url, value("adminPassword")).pipe(
        Output.map(([, password]) => login(password)),
      );
      return {
        container,
        data,
        connection,
        url,
        /** Where runners reach it. */
        direct: direct.url,
        /** What Forgejo writes into every job token as `iss`, once Forgejo answers. */
        issuer: up.issuer,
        /** Where Forgejo publishes the keys it signs job tokens with, once Forgejo answers. */
        jwksUrl: up.jwksUrl,
        ca: tls.ca,
      };
    }),
  );
