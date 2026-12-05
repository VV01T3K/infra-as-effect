// Forgejo with SQLite, serving its own TLS so runners and OpenBao reach it without Traefik. Its secrets come from
// OpenBao as environment variables; the start script moves them into a tmpfs and sets the admin password.
import * as Docker from "@alchemy.run/docker";
import * as Namespace from "alchemy/Namespace";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { Connection } from "../Forgejo/Client.ts";
import { Instance } from "../Forgejo/Instance.ts";
import * as Host from "../Host/index.ts";
import * as OpenBao from "../OpenBao/index.ts";
import * as Data from "./Data.ts";
import { directory, type PinnedImage, pinnedImage, type Target } from "./Target.ts";

/** infra-as-script's services/forgejo/versions.yml (`forgejo_version`), the rootless image. */
export const forgejoImage: PinnedImage = {
  name: "data.forgejo.org/forgejo/forgejo",
  tag: "17.0.2-rootless@sha256:39362ab93a94c0c9b8b330d2a877ddbb3f02fa8c0cba1b8d686d437b39f36a04",
};

/** Where it listens in its container. */
const internalPort = 3000;
/** Its settings and start script on the target, mounted read only. */
const configPath = "/etc/forgejo";
/** The tmpfs its secrets are written to at start. */
const secretsPath = "/run/forgejo";

export interface ForgejoTls {
  /** Forgejo's certificate (PEM, with its intermediates), for the name in `url`. */
  readonly certificate: string;
  /** Its private key (PEM). */
  readonly key: Redacted.Redacted;
  /** The CA that signed it (PEM): what runners and OpenBao trust for Forgejo. */
  readonly ca: string;
}

export interface ForgejoProps {
  readonly target: Target;
  /**
   * Its address for everyone (runners, OpenBao, Git, people): `https://<name>[:<port>]/`, its `ROOT_URL`. It is
   * also in every job token Forgejo signs (`iss`). Its port is published on the target.
   */
  readonly url: string;
  readonly tls: ForgejoTls;
  /** The kv-v2 engine and path in OpenBao its secrets are kept at, e.g. `{ mount: "kv", path: "services/forgejo" }`. */
  readonly secrets: { readonly mount: string; readonly path: string };
  /**
   * The site administrator the deploy logs in as, its password from OpenBao. An account nobody adds a second factor
   * to: Forgejo then refuses its password on the API. The owner's own account is another one.
   */
  readonly admin: { readonly username: string; readonly email: string };
  /** Its data (repositories, the SQLite database): its backup, or why it needs none (rule 7). */
  readonly backup: Data.Backup;
  /**
   * Its directory on the target (app.ini, the start script, the certificate).
   * @default "/opt/forgejo"
   */
  readonly directory?: string;
}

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

/** app.ini: every setting, nothing secret (those are in the tmpfs, by `file:` URIs). */
const renderSettings = (
  url: string,
  host: string,
) => `; Managed by infra-as-effect (src/Components/Forgejo.ts). Read only: a setting changed in the
; web UI or by hand doesn't survive a restart. The secrets are not here: they come from OpenBao at start.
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
 * Writes the secrets from the environment into the tmpfs, makes the administrator or sets its password, and starts
 * Forgejo without the secrets in its environment.
 */
const startScript = `#!/bin/sh
# Managed by infra-as-effect (src/Components/Forgejo.ts): Forgejo's start, its secrets from the environment.
set -eu
umask 077
config=${configPath}/app.ini
printf '%s' "$FORGEJO_SECRET_KEY" > ${secretsPath}/secret_key
printf '%s' "$FORGEJO_INTERNAL_TOKEN" > ${secretsPath}/internal_token
printf '%s' "$FORGEJO_JWT_SECRET" > ${secretsPath}/jwt_secret
printf '%s\\n' "$FORGEJO_TLS_KEY" > ${secretsPath}/tls.key
unset FORGEJO_SECRET_KEY FORGEJO_INTERNAL_TOKEN FORGEJO_JWT_SECRET FORGEJO_TLS_KEY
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
 * Forgejo on `target`, serving HTTPS on `url`'s port: its secrets from OpenBao, its settings and start script in
 * `directory`, its repositories and database in a Docker volume. Returns the container, the `connection` the Forgejo
 * resources take (ready once the container is), and what OpenBao needs to check its job tokens.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const Forgejo = (id: string, props: ForgejoProps) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const { target, tls, admin } = props;
      const { host, port, url } = yield* parseUrl(props.url);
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
      const data = yield* Data.volume("data", { target, backup: props.backup });

      // Every key listed has a value once the secret is deployed (GeneratedSecret's reconcile checks it).
      const value = (key: string) =>
        secrets.values.pipe(
          Output.mapEffect((values) =>
            Effect.fromOption(Record.get(values, key)).pipe(Effect.orDie),
          ),
        );
      const container = yield* Docker.Container("container", {
        context: target.context,
        image: loaded,
        entrypoint: "/usr/bin/dumb-init",
        command: ["--", `${configPath}/start.sh`],
        environment: {
          FORGEJO_SECRET_KEY: value("secretKey"),
          FORGEJO_INTERNAL_TOKEN: value("internalToken"),
          FORGEJO_JWT_SECRET: value("jwtSecret"),
          FORGEJO_ADMIN_PASSWORD: value("adminPassword"),
          FORGEJO_ADMIN_USERNAME: admin.username,
          FORGEJO_ADMIN_EMAIL: admin.email,
          FORGEJO_TLS_KEY: tls.key,
        },
        networks: [{ name: network.name }],
        ports: [{ external: port, internal: internalPort }],
        volumes: [
          { hostPath: path, containerPath: configPath, readOnly: true },
          { hostPath: data.volume.name, containerPath: "/var/lib/gitea" },
        ],
        tmpfs: [{ path: secretsPath, size: "1m", mode: 0o1777 }],
        labels: {
          // Each is read at start only: a new one replaces the container.
          "infra-as-effect.settings-sha256": settings.sha256,
          "infra-as-effect.start-sha256": start.sha256,
          "infra-as-effect.certificate-sha256": certificate.sha256,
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

      // After the container: the resources' sessions wait until Forgejo answers.
      const connection = Output.all(container.name, value("adminPassword")).pipe(
        Output.map(([, password]): Connection => ({
          url,
          username: admin.username,
          password,
          ca: tls.ca,
        })),
      );
      // Forgejo answering: what OpenBao's login for CI waits for before it fetches Forgejo's keys.
      const up = yield* Instance("up", { forgejo: connection });
      return {
        container,
        data,
        connection,
        url,
        /** What Forgejo writes into every job token as `iss`, once Forgejo answers. */
        issuer: up.issuer,
        /** Where Forgejo publishes the keys it signs job tokens with, once Forgejo answers. */
        jwksUrl: up.jwksUrl,
        ca: tls.ca,
      };
    }),
  );
