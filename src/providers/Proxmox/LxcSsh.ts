import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Str from "effect/String";
import { CertificateAuthority } from "../../lib/Ssh/CertificateAuthority.ts";
import { postQuantumKex, RemoteCommandError, SshClient } from "../../lib/Ssh/SshClient.ts";
import { ownerTag } from "./Config.ts";
import { InvalidLxcProps } from "./Errors.ts";
import type { LxcAttributes } from "./LxcGuest.ts";
import type { LxcRestartAttributes } from "./LxcRestart.ts";
import type { SshProviders } from "./Providers.ts";

export interface LxcSshProps {
  /** The Proxmox machine the guest runs on, as SSH names it: `pct exec` runs there, as root. */
  machine: string;
  /**
   * The guest (`LxcGuest`) and its `LxcRestart`, each the whole resource: the setup waits for whichever of them
   * changes (a start is the guest's, a restart the other's), and a guest's `vmid` alone is a stable output, a plain
   * value while planning. Another `vmid`, or `machine`, replaces the resource.
   */
  guest: LxcAttributes;
  restart: LxcRestartAttributes;
  /**
   * The names the guest is reached by over SSH (its address, a DNS name): its host certificate's principals. The
   * first is the SSH destination the resource returns.
   */
  names: ReadonlyArray<string>;
  /**
   * How long a host certificate is valid; a deploy signs a new one when less than a third is left.
   * @default "52 weeks"
   */
  validity?: Duration.Input;
}

export interface LxcSshAttributes {
  /** SSH destination: the first of `names`. */
  host: string;
  machine: string;
  vmid: number;
  names: ReadonlyArray<string>;
  /** The guest's host certificate. */
  certificate: string;
  /** When it stops being valid, in epoch milliseconds. */
  validUntil: number;
  /** The CAs it was set up for. */
  userCaPublicKey: string;
  hostCaPublicKey: string;
}

/**
 * A running container guest's SSH server, set up through its Proxmox machine (`pct exec` over the machine's own SSH)
 * before anything logs in to the guest: sshd installed, enabled and running, logins with the `CertificateAuthority`'s
 * user certificates only, and a host certificate it signed for `names`. Trust comes from the machine, never from a key
 * seen on first connection. Docker engine guests' many sessions fit (`MaxSessions 64`, docs/decisions.md).
 *
 * Removing it removes the CA, the certificate and the settings, so the CA's logins stop working; sshd stays. A stopped
 * guest plans an update (its guest starts it first) and is refused on removal.
 */
export interface LxcSsh extends Resource<
  "Proxmox.LxcSsh",
  LxcSshProps,
  LxcSshAttributes,
  never,
  SshProviders
> {}

export const LxcSsh = Resource<LxcSsh>("Proxmox.LxcSsh");

const settingsPath = "/etc/ssh/sshd_config.d/00-infra-as-effect.conf";
const userCaPath = "/etc/ssh/infra-as-effect-user-ca.pub";
const hostKeyPath = "/etc/ssh/ssh_host_ed25519_key";
const certificatePath = `${hostKeyPath}-cert.pub`;

/**
 * First among the drop-ins, which sshd reads before its own settings: the first value of a setting wins. It names its
 * owner (`ownerTag`), so files a failed deploy left are still this resource's.
 */
const settingsFor = (
  owner: string,
) => `# Managed by infra-as-effect (src/providers/Proxmox/LxcSsh.ts): logins with the lab CA's certificates only.
# Owner: ${owner}
HostKey ${hostKeyPath}
HostCertificate ${certificatePath}
TrustedUserCAKeys ${userCaPath}
AuthorizedKeysFile none
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
KexAlgorithms ${postQuantumKex}
MaxSessions 64
# Alpine's own settings refuse it; the bootstrap run reaches OpenBao through it (src/Lab/Bootstrap.ts).
AllowTcpForwarding local
`;

/** What the guest holds of this resource's state: the settings and CA as one, the certificate, and sshd's state. */
const probe = Arr.join(
  [
    `if [ -f ${settingsPath} ] && [ -f ${userCaPath} ] && [ -f ${certificatePath} ]; then`,
    `  cat ${settingsPath} ${userCaPath}`,
    "  echo ---",
    `  cat ${certificatePath}`,
    "  echo ---",
    "  if command -v rc-service >/dev/null; then",
    "    rc-service --quiet sshd status && rc-update show default | grep -qw sshd && echo running || echo stopped",
    "  else",
    "    systemctl --quiet is-active ssh && systemctl --quiet is-enabled ssh && echo running || echo stopped",
    "  fi",
    "else echo missing; fi",
  ],
  "\n",
);

/**
 * sshd installed, and an ed25519 host key, whose public half it prints. A guest just started brings its network up a
 * moment later: until its init has run the network setup (OpenRC's or ifupdown's `networking`), a package install
 * fails to connect, and so does whatever logs in once this resource is set up, also when sshd was there already (a
 * guest that Proxmox restarted for a change).
 */
const prepare = `set -e
networked() {
  if command -v rc-service >/dev/null; then
    rc-service --quiet networking status
  else
    systemctl --quiet is-active networking
  fi
}
i=0
until networked; do
  [ "$i" -lt 600 ] || { echo 'the guest did not bring its network up within 60 s' >&2; exit 1; }
  sleep 0.1
  i=$((i + 1))
done
if [ ! -x /usr/sbin/sshd ]; then
  if command -v apk >/dev/null; then
    apk add --quiet openssh-server >&2
  else
    apt-get -qq update >&2
    DEBIAN_FRONTEND=noninteractive apt-get -y -qq --no-install-recommends install openssh-server >&2
  fi
fi
[ -f ${hostKeyPath} ] || ssh-keygen -q -t ed25519 -N '' -f ${hostKeyPath} >&2
cut -d' ' -f1,2 ${hostKeyPath}.pub
`;

/** A heredoc writing `content` (public keys and settings only) to `path`. */
const write = (path: string, content: string) =>
  `cat > ${path} <<'INFRA_AS_EFFECT_EOF'\n${Str.trim(content)}\nINFRA_AS_EFFECT_EOF`;

// A guest just started runs its init a moment later: systemctl fails until systemd has made its socket.
const restart = `if command -v rc-service >/dev/null; then
  rc-update add sshd default >/dev/null
  rc-service --quiet sshd restart >&2
else
  i=0
  until [ -S /run/systemd/private ]; do
    [ "$i" -lt 600 ] || { echo 'systemd did not start within 60 s' >&2; exit 1; }
    sleep 0.1
    i=$((i + 1))
  done
  systemctl enable --quiet ssh
  systemctl restart ssh
fi`;

const install = (settings: string, userCaPublicKey: string, certificate: string) => `set -e
umask 022
${write(userCaPath, userCaPublicKey)}
${write(certificatePath, certificate)}
${write(settingsPath, settings)}
${restart}
# sshd reads the drop-ins only where its own settings include them. After the restart: on Debian, \`sshd -T\` needs the
# directory systemd makes when ssh starts.
sshd -T | grep -qx 'trustedusercakeys ${userCaPath}' || { echo 'sshd does not read ${settingsPath}' >&2; exit 1; }
`;

/** Removes what the settings naming `owner` set up, whichever of its files remain; another owner's stay. */
const uninstall = (
  owner: string,
) => `grep -qxF '# Owner: ${owner}' ${settingsPath} 2>/dev/null || exit 0
rm -f ${settingsPath} ${userCaPath} ${certificatePath}
${restart}
`;

const validName = /^[A-Za-z0-9._-]+$/;

const validate = (props: LxcSshProps) =>
  props.names.length > 0 && Arr.every(props.names, (name) => validName.test(name))
    ? Effect.succeed(props)
    : InvalidLxcProps.make({
        vmid: props.guest.vmid,
        prop: "names",
        reason: `name at least one SSH name, each letters, digits, . _ - (got ${Arr.join(props.names, ", ")})`,
      });

const ownerOf = Effect.fnUntraced(function* (fqn: string) {
  const stack = yield* Stack;
  const stage = yield* Stage;
  return ownerTag({ stack: stack.name, stage, fqn });
});

export const LxcSshProvider = Provider.effect(
  LxcSsh,
  Effect.gen(function* () {
    const ssh = yield* SshClient;
    const ca = yield* CertificateAuthority;

    const inGuest = (machine: string, vmid: number, script: string) =>
      ssh.run(machine, `pct exec ${vmid} -- sh -s`, { stdin: script });
    /** The guest's state on the machine; `pct status` fails for an absent guest, and for nothing else expected. */
    const status = Effect.fnUntraced(function* (machine: string, vmid: number) {
      const command = `pct status ${vmid}`;
      const output = yield* ssh.exec(machine, command);
      if (output.exitCode === 0) {
        return Str.includes("status: running")(output.stdout) ? "running" : "stopped";
      }
      if (Str.includes("does not exist")(output.stderr)) return "absent";
      return yield* RemoteCommandError.make({
        host: machine,
        command,
        exitCode: output.exitCode,
        stderr: output.stderr,
      });
    });
    /** What the running guest holds now, `undefined` when it holds none of it. */
    const observe = Effect.fnUntraced(function* (machine: string, vmid: number) {
      const found = yield* inGuest(machine, vmid, probe);
      if (Str.trim(found) === "missing") return undefined;
      const [held, certificate, service] = Str.split(found, "\n---\n");
      return {
        held: Str.trim(held),
        certificate: Str.trim(certificate ?? ""),
        running: Str.trim(service ?? "") === "running",
      };
    });
    const wanted = (owner: string) => Str.trim(`${settingsFor(owner)}${ca.userCaPublicKey}`);

    return LxcSsh.Provider.of({
      list: () => Effect.succeed([]),
      stables: [],

      read: Effect.fn(function* ({ fqn, olds, output }) {
        const machine = output?.machine ?? olds.machine;
        const vmid = output?.vmid ?? olds.guest.vmid;
        const state = yield* status(machine, vmid);
        if (state === "absent") return undefined;
        // Nothing in it can be read: as recorded, and the plan's update starts it first.
        if (state === "stopped") return output;
        const found = yield* observe(machine, vmid);
        if (found === undefined) return undefined;
        if (output !== undefined) return { ...output, certificate: found.certificate };
        const attributes: LxcSshAttributes = {
          host: olds.names[0] ?? "",
          machine,
          vmid,
          names: olds.names,
          certificate: found.certificate,
          validUntil: 0,
          userCaPublicKey: "",
          hostCaPublicKey: "",
        };
        // Files a failed deploy of this resource left are its own.
        const owner = yield* ownerOf(fqn);
        return Str.includes(`# Owner: ${owner}\n`)(found.held) ? attributes : Unowned(attributes);
      }),

      diff: Effect.fn(function* ({ fqn, olds, news, output }) {
        // The guest or its restart changes: set up again after it, so whatever logs in to `host` waits for it too.
        if (!isResolved(news)) return { action: "update", stables: [] } as const;
        const props = yield* validate(news);
        const machine = output?.machine ?? olds.machine;
        const vmid = output?.vmid ?? olds.guest.vmid;
        if (machine !== props.machine || vmid !== props.guest.vmid) {
          return { action: "replace" } as const;
        }
        if (output === undefined) return { action: "update", stables: [] } as const;
        const now = yield* Clock.currentTimeMillis;
        const validity = Duration.toMillis(Duration.fromInputUnsafe(props.validity ?? "52 weeks"));
        const found =
          (yield* status(machine, vmid)) === "running" ? yield* observe(machine, vmid) : undefined;
        const owner = yield* ownerOf(fqn);
        const current =
          found !== undefined &&
          found.running &&
          found.held === wanted(owner) &&
          found.certificate === Str.trim(output.certificate) &&
          output.userCaPublicKey === ca.userCaPublicKey &&
          output.hostCaPublicKey === ca.hostCaPublicKey &&
          Arr.join(output.names, ",") === Arr.join(props.names, ",") &&
          output.validUntil - now > validity / 3;
        return current
          ? ({ action: "noop" } as const)
          : ({ action: "update", stables: [] } as const);
      }),

      reconcile: Effect.fn(function* ({ fqn, news, session }) {
        const props = yield* validate(news);
        const { machine, names } = props;
        const { vmid } = props.guest;
        const validity = Duration.fromInputUnsafe(props.validity ?? "52 weeks");
        yield* session.note(`setting up sshd in guest ${vmid} on ${machine}`);
        const hostKey = yield* inGuest(machine, vmid, prepare);
        const now = yield* Clock.currentTimeMillis;
        const certificate = yield* ca.signHostKey({
          publicKey: Str.trim(hostKey),
          principals: names,
          validity,
        });
        const owner = yield* ownerOf(fqn);
        const settings = settingsFor(owner);
        yield* inGuest(machine, vmid, install(settings, ca.userCaPublicKey, certificate));
        const attributes: LxcSshAttributes = {
          host: names[0] ?? "",
          machine,
          vmid,
          names,
          certificate,
          validUntil: now + Duration.toMillis(validity),
          userCaPublicKey: ca.userCaPublicKey,
          hostCaPublicKey: ca.hostCaPublicKey,
        };
        return attributes;
      }),

      delete: Effect.fn(function* ({ fqn, output }) {
        const state = yield* status(output.machine, output.vmid);
        if (state === "stopped") {
          return yield* InvalidLxcProps.make({
            vmid: output.vmid,
            prop: "guest",
            reason:
              "the guest is stopped, so its SSH settings can't be removed: start it, or remove the guest",
          });
        }
        if (state === "absent") return undefined;
        // Only this resource's: another guest may have taken the vmid since.
        const owner = yield* ownerOf(fqn);
        yield* inGuest(output.machine, output.vmid, uninstall(owner));
        return undefined;
      }),
    });
  }),
);
