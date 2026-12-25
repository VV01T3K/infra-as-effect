/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// Who may log in, as `Access` sets it up: on a dev server of OpenBao, with a dev guest as the machine, and as a guest of it.
import { expect } from "bun:test";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Lab from "../../src/Lab/index.ts";
import { CertificateAuthority } from "../../src/lib/Ssh/CertificateAuthority.ts";
import { makeIdentity, SshClient } from "../../src/lib/Ssh/SshClient.ts";
import * as Host from "../../src/providers/Host/index.ts";
import * as OpenBao from "../../src/providers/OpenBao/index.ts";
import * as Dev from "../fixtures/DevGuests.ts";
import * as Test from "../fixtures/Harness.ts";
import { type Current, currentSsh } from "../fixtures/Logins.ts";
import * as OpenBaoStage from "../fixtures/OpenBaoServer.ts";
import { actions } from "../fixtures/Plan.ts";
import { describe } from "../lib/Ssh/certificate.ts";

const connection = Deferred.makeUnsafe<OpenBao.Connection>();
const client = Deferred.makeUnsafe<SshClient["Service"]>();

const { test, beforeAll } = Test.make({
  providers: Layer.mergeAll(
    OpenBao.providers().pipe(
      Layer.provide(connection.pipe(Deferred.await, Layer.succeed(OpenBao.Credentials))),
    ),
    Host.providers().pipe(Layer.provide(client.pipe(Deferred.await, Layer.effect(SshClient)))),
  ),
});

/** Where OpenBao's settings would be on its host. */
const directory = "/opt/openbao";

const fixture = beforeAll(
  Effect.gen(function* () {
    const server = yield* OpenBaoStage.make({ name: "access" });
    const login = { address: server.address, token: server.deployToken };
    yield* Deferred.succeed(connection, login);
    const http = yield* HttpClient.HttpClient;
    const bao = yield* OpenBao.OpenBaoClient.make.pipe(
      Effect.provideService(OpenBao.Credentials, Effect.succeed(login)),
      Effect.provideService(HttpClient.HttpClient, http),
    );
    // The bootstrap run's own CA, which the machine trusts first.
    const ca = yield* CertificateAuthority.makeLocal;
    const stage = yield* Dev.make({ name: "access", guests: 1 }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );
    const guest = yield* Effect.fromOption(Arr.get(stage.guests, 0));
    // Root's trusted keys where a Proxmox machine's sshd reads them, once it is reloaded.
    yield* Dev.inGuest(
      guest,
      `mkdir -p ${directory} && mkdir -m 700 /root/.ssh && echo 'AuthorizedKeysFile .ssh/authorized_keys2' > /etc/ssh/sshd_config.d/keys.conf`,
    );
    const identity = yield* makeIdentity({ principals: ["root"], validity: "1 hour" }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );
    const ssh = yield* SshClient.make({ identity, knownHosts: stage.knownHosts, user: "root" });
    const current: Current = Ref.makeUnsafe({ ca, ssh });
    yield* Deferred.succeed(client, currentSsh(current));
    return { bao, guest, current };
  }),
);

const Signed = Schema.Struct({ signed_key: Schema.String });

test.provider(
  "OpenBao signs logins as root and the guests' host keys, nothing else and for no longer, and the next deploy logs in with one",
  (stack) =>
    Effect.gen(function* () {
      const { bao, guest, current } = yield* fixture;
      const names = [guest.name, guest.address];
      const access = Lab.Access("access", {
        openbao: { directory, host: guest.address },
        machines: [guest.address],
        guests: names,
        services: ["git.lab.example.test"],
      }).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "destroy"));
      yield* stack.destroy();
      yield* stack.deploy(access);

      const publicKey = yield* Dev.inGuest(guest, "cat /etc/ssh/ssh_host_ed25519_key.pub");
      const sign = (
        { mount, role }: { readonly mount: string; readonly role: string },
        request: Readonly<Record<string, unknown>>,
      ) => bao.write(`${mount}/sign/${role}`, "test", { public_key: publicKey, ...request });
      const certificate = (...request: Parameters<typeof sign>) =>
        sign(...request).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Signed)),
          Effect.flatMap((signed) => describe(Str.trim(signed.signed_key))),
        );
      const { user, host } = Lab.signers;

      // A login: root, three hours (and the thirty seconds before now), running commands and nothing else.
      const root = yield* certificate(user, { valid_principals: "root" });
      expect(root).toEqual({
        seconds: 3 * 60 * 60 + 30,
        principals: ["root"],
        options: ["(none)"],
        extensions: ["(none)"],
      });
      // A host key: a guest's, for a year.
      const year = 52 * 7 * 24 * 60 * 60;
      const hostKey = yield* certificate(host, {
        cert_type: "host",
        valid_principals: guest.name,
        ttl: `${year}s`,
      });
      expect(hostKey).toMatchObject({ seconds: year + 30, principals: [guest.name] });

      const refused = yield* Effect.all(
        {
          user: Effect.flip(sign(user, { valid_principals: "nobody" })),
          longLogin: Effect.flip(sign(user, { valid_principals: "root", ttl: "30h" })),
          forwarding: Effect.flip(
            sign(user, { valid_principals: "root", extensions: { "permit-port-forwarding": "" } }),
          ),
          host: Effect.flip(
            sign(host, { cert_type: "host", valid_principals: "bank.example.test" }),
          ),
          longHost: Effect.flip(
            sign(host, { cert_type: "host", valid_principals: guest.name, ttl: `${10 * year}s` }),
          ),
        },
        { concurrency: "unbounded" },
      );
      expect(refused.user.message).toContain("nobody is not a valid value for valid_principals");
      expect(refused.longLogin.message).toContain("ttl is larger than maximum allowed");
      expect(refused.forwarding.message).toContain("are not on allowed list");
      expect(refused.host.message).toContain(
        "bank.example.test is not a valid value for valid_principals",
      );
      expect(refused.longHost.message).toContain("ttl is larger than maximum allowed");

      // The guest with a host key OpenBao signed, and a login it signed: the next deploy goes over both.
      const ca = yield* CertificateAuthority.makeOpenBao(Lab.signers).pipe(
        Effect.provideService(OpenBao.OpenBaoClient, bao),
      );
      const signedHostKey = yield* ca.signHostKey({
        publicKey,
        principals: names,
        validity: "1 day",
      });
      yield* Dev.installHostCertificate(guest, signedHostKey);
      const ssh = yield* Lab.connect({ machines: {}, guests: names }, ca);
      yield* Ref.set(current, { ca, ssh });
      yield* Dev.inGuest(guest, `rm ${directory}/backup-mount`);
      const plan = yield* stack.plan(access).pipe(Effect.map(actions));
      expect(plan["access/openbao-backup-login/mount"]).toBe("update");
      yield* stack.deploy(access);
      const written = yield* Dev.inGuest(guest, `cat ${directory}/backup-mount`);
      expect(written).toBe("approle");
      yield* stack.destroy();
    }),
);
