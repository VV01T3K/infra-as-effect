import { adopt } from "alchemy/AdoptPolicy";
import * as Namespace from "alchemy/Namespace";
import * as Output from "alchemy/Output";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as AptSource from "../lib/AptSource.ts";
import { quote } from "../lib/Ssh/SshClient.ts";
import * as Host from "../providers/Host/index.ts";
import * as PdmProvider from "../providers/Pdm/index.ts";
import * as Proxmox from "../providers/Proxmox/index.ts";
import type { Target, Value } from "../Target.ts";
import { proxmoxReleaseKey } from "./Key.ts";

/** What PDM may do on each machine: see everything, start, stop and migrate guests. No root. */
export const privileges = [
  "Sys.Audit",
  "VM.Audit",
  "Datastore.Audit",
  "SDN.Audit",
  "Pool.Audit",
  "Mapping.Audit",
  "VM.PowerMgmt",
  "VM.Migrate",
] as const;

/** PDM's login on a Proxmox machine. */
export interface PdmToken {
  readonly authid: Value<string>;
  readonly secret: Value<Redacted.Redacted>;
}

/**
 * PDM's access to one Proxmox machine, through its API: the role `PDM` with `privileges`, the user `pdm@pve` (no
 * password) holding it on `/`, and its token `pdm@pve!pdm` with the user's rights.
 */
export const PdmAccess = (id: string) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const role = yield* Proxmox.Role("role", { roleid: "PDM", privileges });
      const user = yield* Proxmox.User("user", {
        userid: "pdm@pve",
        comment: "Proxmox Datacenter Manager (infra-as-effect)",
      });
      yield* Proxmox.Acl("acl", { path: "/", roleid: role.roleid, userid: user.userid });
      const token = yield* Proxmox.ApiToken("token", { userid: user.userid, tokenid: "pdm" });
      return { authid: token.fullTokenid, secret: token.secret };
    }),
  );

export interface PdmMachine {
  /** Its API's address. */
  readonly address: string;
  /** SHA-256 of the certificate its API shows. */
  readonly fingerprint: Value<string>;
  readonly token: PdmToken;
}

export interface PdmProps<Machine extends string> {
  /** PDM's guest (Debian). */
  readonly guest: Pick<Target, "host">;
  /** What its web UI and API show (PEM). */
  readonly tls: { readonly certificate: Value<string>; readonly key: Value<Redacted.Redacted> };
  /**
   * root's password, for PDM's web UI (Linux PAM) and the console, as a SHA-512 crypt hash (`openssl passwd -6`);
   * from OpenBao (`kv/services/pdm`).
   */
  readonly rootPasswordHash: Value<Redacted.Redacted>;
  /** Each Proxmox machine, a remote named like it. */
  readonly machines: { readonly [M in Machine]: PdmMachine };
}

const managedBy = "src/Pdm/Pdm.ts";

/** Where PDM keeps its certificate and key; its API runs as www-data. */
const authDirectory = "/etc/proxmox-datacenter-manager/auth";

/** A SHA-512 crypt hash, as `openssl passwd -6` or `mkpasswd -m sha-512` make it. */
const sha512Crypt = /^\$6\$(rounds=[0-9]+\$)?[./A-Za-z0-9]{1,16}\$[./A-Za-z0-9]{86}$/;

/**
 * Proxmox Datacenter Manager on `guest`: one web UI (port 8443) for machines that aren't a cluster. Installed from
 * Proxmox's free source, the paid one turned off (it answers 401 without a subscription and breaks every apt update).
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const Pdm = <const Machine extends string>(id: string, props: PdmProps<Machine>) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const host = props.guest.host;
      const source = yield* Host.File("source", {
        host,
        path: "/etc/apt/sources.list.d/proxmox.sources",
        content: AptSource.render({
          uris: "http://download.proxmox.com/debian/pdm",
          suites: "trixie",
          components: "pdm-no-subscription",
          key: proxmoxReleaseKey,
          managedBy,
        }),
      });
      // The package ships this file: written first, dpkg keeps ours.
      const paid = yield* Host.File("paid-source", {
        host,
        path: "/etc/apt/sources.list.d/pdm-enterprise.sources",
        content: AptSource.render({
          uris: "https://enterprise.proxmox.com/debian/pdm",
          suites: "trixie",
          components: "pdm-enterprise",
          key: proxmoxReleaseKey,
          enabled: false,
          managedBy: `${managedBy}: needs a subscription`,
        }),
      }).pipe(adopt(true));
      // The container package: PDM without a kernel of its own.
      const pdm = yield* Host.Package("package", {
        host: Output.map(Output.all(source.host, paid.host), () => host),
        name: "proxmox-datacenter-manager-container-meta",
      });
      // PDM made itself a self-signed pair when the package started it: ours replaces it.
      const pair = yield* Effect.forEach(
        [
          { id: "certificate", file: "api.pem", content: props.tls.certificate },
          { id: "key", file: "api.key", content: props.tls.key },
        ],
        ({ id: part, file, content }) =>
          Host.File(part, {
            host: pdm.host,
            path: `${authDirectory}/${file}`,
            content,
            mode: "0640",
            group: "www-data",
          }).pipe(adopt(true)),
        { concurrency: 1 },
      );
      // The package enables and starts them: taking them over is an adoption. The first is the one that shows the
      // certificate.
      const revisions = Arr.map(pair, (file) => file.revision);
      const services = yield* Effect.forEach(
        [
          { name: "proxmox-datacenter-api", restartOn: revisions },
          { name: "proxmox-datacenter-privileged-api", restartOn: [] },
        ],
        ({ name, restartOn }) =>
          Host.Service(name, { host: pdm.host, name, restartOn }).pipe(adopt(true)),
        { concurrency: 1 },
      );

      // root's password as its SHA-512 crypt hash, set with `chpasswd -e`: no clear text on the guest. The check
      // compares it with /etc/shadow, so a password changed or locked by hand is set again.
      const hash = props.rootPasswordHash.pipe(Output.asOutput, Output.map(Redacted.value));
      yield* Host.Command("root-password-set", {
        host,
        run: Output.map(hash, (value) =>
          sha512Crypt.test(value)
            ? `printf '%s\\n' ${quote(`root:${value}`)} | chpasswd -e`
            : "echo 'rootPasswordHash is not a SHA-512 crypt hash ($6$...)' >&2; exit 1",
        ),
        check: Output.map(
          hash,
          (value) => `[ "$(getent shadow root | cut -d: -f2)" = ${quote(value)} ]`,
        ),
        // Removed, the password stops working; root still logs in with SSH certificates and the console.
        undo: "usermod -L root",
      });

      const byName = Order.mapInput(Order.String, ([name]: readonly [string, unknown]) => name);
      const machines = Arr.sort(Record.toEntries<string, PdmMachine>(props.machines), byName);
      const remotes = yield* Effect.forEach(
        machines,
        ([name, machine]) =>
          PdmProvider.Remote(`remote-${name}`, {
            host: Output.map(
              Output.all(...Arr.map(services, (service) => service.host)),
              () => host,
            ),
            id: name,
            nodes: Output.map(Output.asOutput(machine.fingerprint), (fingerprint) => [
              { address: machine.address, fingerprint },
            ]),
            authid: machine.token.authid,
            token: machine.token.secret,
          }),
        { concurrency: 1 },
      );
      return { remotes };
    }),
  );
