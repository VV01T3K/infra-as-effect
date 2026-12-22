import * as Namespace from "alchemy/Namespace";
import * as Output from "alchemy/Output";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";
import * as Host from "../providers/Host/index.ts";
import type { Value } from "../Target.ts";

/**
 * Where root on a Proxmox machine names the CA it takes certificates from. Debian's sshd reads this file next to
 * `authorized_keys`, which on Proxmox VE is a link into its own `/etc/pve` and holds the owner's YubiKeys. Read at
 * every login: a change needs no reload. Not `TrustedUserCAKeys`: sshd takes one value of it and one list of
 * principals for every CA, so naming ours there would refuse certificates from a CA the machine already trusts.
 */
export const machineTrustPath = "/root/.ssh/authorized_keys2";

const trustLine = (userCaPublicKey: string) =>
  `cert-authority,principals="root" ${userCaPublicKey}\n`;

export interface MachineTrustProps {
  /** The machine, as SSH names it. */
  readonly host: string;
  /** The CA whose user certificates for `root` log in as root: OpenBao's, once it runs. */
  readonly userCaPublicKey: Value<string>;
}

/**
 * Makes a Proxmox machine take root logins certified by `userCaPublicKey`; its other ways in stay as they are. Before
 * any CA, the owner makes it trust the bootstrap's temporary CA once by hand (`trustScript`); a deploy then takes the
 * same file over (adoption) and moves it to OpenBao's CA. Removing it leaves the file: a stack never locks itself out.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const MachineTrust = (id: string, props: MachineTrustProps) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const { host, userCaPublicKey } = props;
      yield* Host.File("user-ca", {
        host,
        path: machineTrustPath,
        content: Output.map(Output.asOutput(userCaPublicKey), trustLine),
        mode: "0600",
      });
      return { host, userCaPublicKey };
    }),
  ).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "retain"));

/**
 * The shell script the owner runs once as root on a machine, logged in with a YubiKey, to trust the bootstrap's
 * temporary CA: the same file `MachineTrust` writes, so a later deploy adopts it. sshd is left alone.
 */
export const trustScript = (userCaPublicKey: string) => `set -e
umask 077
cat > ${machineTrustPath} <<'EOF'
${trustLine(userCaPublicKey)}EOF
`;
