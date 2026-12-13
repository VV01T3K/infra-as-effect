import * as Docker from "@alchemy.run/docker";
import type { Input } from "alchemy/Input";
import * as Namespace from "alchemy/Namespace";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import type * as Redacted from "effect/Redacted";
import * as Data from "../Backups/Data.ts";
import { quote } from "../lib/Ssh/SshClient.ts";
import * as Host from "../providers/Host/index.ts";
import { type PinnedImage, pinnedImage, secretFiles, type Target } from "../Target.ts";

/** The version the lab runs (infra-as-script's services/technitium/versions.yml), pinned by digest. */
export const technitiumImage: PinnedImage = {
  name: "docker.io/technitium/dns-server",
  tag: "15.6.2@sha256:eb48ac5c135f4ab936b536f74f853d53e15ab39ef37fdbc9598a089b90d9f245",
};

/** Its web service over HTTPS: where the Technitium resources and the other nodes call it. */
export const webPort = 53443;

export interface TechnitiumServerProps {
  readonly target: Target;
  /** The node's name in the cluster; the server calls itself `<name>.<domain>`. */
  readonly name: string;
  /** The cluster's domain (`Technitium.Cluster`'s), which never changes. */
  readonly domain: string;
  /** The address the other nodes and the stack reach it at: its machine's own. */
  readonly address: string;
  /**
   * The administrator's password. Technitium takes it only when it starts with no settings yet; afterwards the
   * cluster's primary keeps it (joining replaces a node's users with the primary's).
   */
  readonly adminPassword: Input<Redacted.Redacted>;
  /**
   * The web service's certificate for `<name>.<domain>` and `address`, with its key, as PKCS#12 without a password,
   * in base64: Technitium reads no PEM. The stack trusts the CA that signed it.
   */
  readonly certificate: Input<Redacted.Redacted>;
  /** Its settings and zones (`/etc/dns`): their backup, or why they need none. */
  readonly backup: Data.Backup;
  /**
   * Its secret folder on the target.
   * @default "/opt/technitium-secrets"
   */
  readonly secrets?: string;
}

/**
 * A Technitium DNS server, one node of the cluster, on `target`'s host network: DNS on port 53 of every address of
 * its machine, with the clients' real addresses in its logs. Returns the node as `Technitium.Cluster` takes it.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const TechnitiumServer = (id: string, props: TechnitiumServerProps) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const { target, name, domain, address } = props;
      const folder = props.secrets ?? "/opt/technitium-secrets";
      const files = yield* secretFiles("secret-files", target, folder, {
        admin_password: props.adminPassword,
        "node.pfx.base64": props.certificate,
      });
      // Technitium reads only a binary certificate file, and files are written as text: decoded beside it, as root.
      const encoded = quote(`${folder}/node.pfx.base64`);
      const decoded = quote(`${folder}/node.pfx`);
      const certificate = yield* Host.Command("certificate", {
        // After the secret files: the check compares the decoded file with the encoded one at every deploy.
        host: Output.map(Output.all(...Record.values(files.labels)), () => target.host),
        run: `base64 -d < ${encoded} > ${decoded}.new && chmod 0444 ${decoded}.new && mv ${decoded}.new ${decoded}`,
        check: `[ -f ${decoded} ] && [ "$(base64 -d < ${encoded} | sha256sum)" = "$(sha256sum < ${decoded})" ]`,
        undo: `rm -f ${decoded}`,
      });
      const loaded = yield* pinnedImage("image", technitiumImage, target);
      const data = yield* Data.volume("data", { target, backup: props.backup });
      const container = yield* Docker.Container("container", {
        context: target.context,
        name: "technitium",
        hostname: name,
        image: loaded,
        networkMode: "host",
        environment: {
          // Read only when it starts with no settings yet.
          DNS_SERVER_DOMAIN: `${name}.${domain}`,
          DNS_SERVER_ADMIN_PASSWORD_FILE: "/run/secrets/admin_password",
          DNS_SERVER_PREFER_IPV6: "false",
          DNS_SERVER_WEB_SERVICE_ENABLE_HTTPS: "true",
          DNS_SERVER_WEB_SERVICE_HTTPS_PORT: `${webPort}`,
          DNS_SERVER_WEB_SERVICE_TLS_CERTIFICATE_PATH: "/run/secrets/node.pfx",
        },
        volumes: [
          { hostPath: data.volume.name, containerPath: "/etc/dns" },
          ...files.volumes,
          {
            hostPath: `${folder}/node.pfx`,
            containerPath: "/run/secrets/node.pfx",
            readOnly: true,
          },
        ],
        labels: {
          ...files.labels,
          // A single mounted file: a new one, also one put back after a change on the host, needs a new container.
          "infra-as-effect.certificate-revision": certificate.revision,
        },
        restart: "unless-stopped",
        dnsSearch: ["."],
        start: true,
      });
      // Technitium listens a few seconds after its container starts: the node is handed on once it answers (its image
      // has curl; the certificate is not what this asks about). The mark names the container it waited for, so a new
      // container is waited for again.
      const answers = `docker exec technitium curl --silent --insecure --max-time 5 --output /dev/null https://127.0.0.1:${webPort}/`;
      const mark = "/run/infra-as-effect-technitium-answers";
      const ready = yield* Host.Command("ready", {
        host: target.host,
        run: Output.map(
          container.id,
          (made) =>
            `end=$(($(date +%s) + 120))
until ${answers}; do
  if [ "$(date +%s)" -ge "$end" ]; then echo "technitium did not answer on ${webPort}" >&2; exit 1; fi
  sleep 1
done
printf '%s' ${made} > ${mark}`,
        ),
        check: Output.map(container.id, (made) => `[ "$(cat ${mark} 2>/dev/null)" = ${made} ]`),
        undo: `rm -f ${mark}`,
      });
      // Once it answers, through the container: the cluster is made after the server and removed before it.
      const node = {
        name,
        url: Output.map(ready.host, () => `https://${address}:${webPort}`),
        address,
      };
      return { container, data, node };
    }),
  );
