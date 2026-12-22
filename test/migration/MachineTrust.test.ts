// The owner's one-time script (`Lab.trustScript`) on a machine infra-as-script set up: its sshd already trusts the old
// OpenBao's CA for CI, with a list of the principals root takes. Both labs' logins must work until the old one is gone.
import { expect } from "bun:test";
import * as Test from "@alchemy.run/test/Bun";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Str from "effect/String";
import { trustScript } from "../../src/Lab/MachineTrust.ts";
import { CertificateAuthority } from "../../src/lib/Ssh/CertificateAuthority.ts";
import { makeIdentity, SshClient, SshConnectionError } from "../../src/lib/Ssh/SshClient.ts";
import * as Debian from "../fixtures/DebianGuests.ts";
import * as Dev from "../fixtures/DevGuests.ts";

const { test } = Test.make({ providers: Layer.empty });

/** infra-as-script's drop-in and principals (hosts/tasks/trust-ci-certificates.yml), over Debian's own defaults. */
const oldTrust = (userCaPublicKey: string) => `set -e
mkdir -p -m 700 /root/.ssh
mkdir -p /etc/ssh/auth_principals
echo '${userCaPublicKey}' > /etc/ssh/ci-ssh-ca.pub
echo 'restrict ci-deploy' > /etc/ssh/auth_principals/root
cat > /etc/ssh/sshd_config.d/20-ci-certificates.conf <<'CONF'
TrustedUserCAKeys /etc/ssh/ci-ssh-ca.pub
AuthorizedPrincipalsFile /etc/ssh/auth_principals/%u
AuthorizedKeysFile .ssh/authorized_keys .ssh/authorized_keys2
CONF
systemctl restart ssh`;

test(
  "a machine that trusts the old lab's CI takes the new run's certificates after the owner's script, and still the old CI's",
  Effect.gen(function* () {
    const stage = yield* Debian.make({ name: "machine-trust", guests: 1 }).pipe(
      Effect.provideServiceEffect(CertificateAuthority, CertificateAuthority.makeLocal),
    );
    const machine = yield* Effect.fromOption(Arr.get(stage.guests, 0));
    const oldCa = yield* CertificateAuthority.makeLocal;
    const newCa = yield* CertificateAuthority.makeLocal;
    const login = (ca: CertificateAuthority["Service"], principal: string) =>
      Effect.gen(function* () {
        const identity = yield* makeIdentity({ principals: [principal], validity: "10 minutes" });
        const ssh = yield* SshClient.make({ identity, knownHosts: stage.knownHosts, user: "root" });
        const hostname = yield* ssh.run(machine.address, "hostname");
        return Str.trim(hostname);
      }).pipe(Effect.provideService(CertificateAuthority, ca), Effect.scoped);

    yield* Dev.inGuest(machine, oldTrust(oldCa.userCaPublicKey));
    const oldBefore = yield* login(oldCa, "ci-deploy");
    expect(oldBefore).toBe(machine.name);
    const refused = yield* Effect.flip(login(newCa, "root"));
    expect(refused).toBeInstanceOf(SshConnectionError);

    yield* Dev.inGuest(machine, trustScript(newCa.userCaPublicKey));
    const newAfter = yield* login(newCa, "root");
    expect(newAfter).toBe(machine.name);
    const oldAfter = yield* login(oldCa, "ci-deploy");
    expect(oldAfter).toBe(machine.name);
    // Only certificates for root: the CA signs others for other users.
    const other = yield* Effect.flip(login(newCa, "someone"));
    expect(other).toBeInstanceOf(SshConnectionError);
  }),
  { timeout: 300_000 },
);
