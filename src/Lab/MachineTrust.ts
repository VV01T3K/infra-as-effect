import * as Namespace from "alchemy/Namespace";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";
import * as Host from "../providers/Host/index.ts";

/** The user CA keys root logins on a Proxmox machine take, besides its `authorized_keys` (the owner's YubiKeys). */
export const userCaPath = "/etc/ssh/infra-as-effect-machine-user-ca.pub";
/**
 * sshd's setting naming them. sshd keeps the first value it reads and reads its drop-ins first, in name order: `00-`
 * comes before the machine's own.
 */
export const settingPath = "/etc/ssh/sshd_config.d/00-infra-as-effect-machine.conf";

/** The drop-in's content. */
export const setting = `TrustedUserCAKeys ${userCaPath}\n`;

export interface MachineTrustProps {
  /** The machine, as SSH names it. */
  readonly host: string;
  /** The CA whose user certificates log in as root: OpenBao's, once it runs. */
  readonly userCaPublicKey: string;
}

/**
 * Makes a Proxmox machine take root logins certified by `userCaPublicKey`, and no other CA's. Before any CA, the owner
 * makes it trust the bootstrap's temporary CA once by hand (`trustScript`); a deploy then takes the same files over
 * (adoption) and moves them to OpenBao's CA. Removing it changes nothing on the machine: its sshd is never stopped.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const MachineTrust = (id: string, props: MachineTrustProps) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const { host } = props;
      const keys = yield* Host.File("user-ca", {
        host,
        path: userCaPath,
        content: `${props.userCaPublicKey}\n`,
      });
      const config = yield* Host.File("setting", { host, path: settingPath, content: setting });
      // Debian's sshd: a restart keeps the sessions it already has.
      yield* Host.Service("sshd", {
        host,
        name: "ssh",
        restartOn: [keys.revision, config.revision],
      });
      return { host, userCaPublicKey: props.userCaPublicKey };
    }),
  ).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "retain"));

/**
 * The shell script the owner runs once as root on a machine, logged in with a YubiKey, to trust the bootstrap's
 * temporary CA: the same files `MachineTrust` writes, so a later deploy adopts them.
 */
export const trustScript = (userCaPublicKey: string) => `set -e
cat > ${userCaPath} <<'EOF'
${userCaPublicKey}
EOF
cat > ${settingPath} <<'EOF'
${setting}EOF
chmod 0644 ${userCaPath} ${settingPath}
sshd -t
systemctl restart ssh
`;
