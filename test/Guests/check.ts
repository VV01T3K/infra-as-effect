import { DockerEnvironment } from "@alchemy.run/docker/Docker";
// What the tests of the lab's guests share (`*.check.test.ts` here): a Proxmox VE in QEMU of each file's own
// (test/fixtures/ProxmoxVe.ts), so the files run beside each other, and providers that log in with the run's CA.
import * as PveApi from "@distilled.cloud/proxmox";
import * as Plan from "alchemy/Plan";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Str from "effect/String";
import * as Owner from "../../src/lib/Owner.ts";
import { CertificateAuthority } from "../../src/lib/Ssh/CertificateAuthority.ts";
import { makeIdentity, postQuantumKex, SshClient } from "../../src/lib/Ssh/SshClient.ts";
import * as DockerSsh from "../../src/providers/Docker/index.ts";
import * as Host from "../../src/providers/Host/index.ts";
import * as Proxmox from "../../src/providers/Proxmox/index.ts";
import * as Test from "../fixtures/Harness.ts";
import { type Current, currentCa, currentSsh } from "../fixtures/Logins.ts";
import * as Check from "../fixtures/ProxmoxVe.ts";

/** A guest's network: the node's bridge, on QEMU's user network. */
export const network = (address: string) => ({
  bridge: "vmbr0",
  address: `${address}/24`,
  gateway: "10.0.2.2",
});

/** What a plan changes, and how, each resource by its full name. */
export const changes = (plan: Plan.Plan) =>
  Record.fromEntries(
    Arr.flatMap(Plan.describePlan(plan).resources, (row) =>
      row.action === "noop" ? [] : [[row.fqn, row.action] as const],
    ),
  );

/** What a guest's sshd goes by, of what decides who logs in and what a login may do. */
export const sshdSettings = (guest: {
  readonly ssh: SshClient["Service"];
  readonly address: string;
}) =>
  guest.ssh
    .run(
      guest.address,
      "sshd -T | grep -E '^(allowtcpforwarding|authenticationmethods|authorizedkeysfile|kbdinteractiveauthentication|kexalgorithms|maxsessions|passwordauthentication|permitrootlogin|trustedusercakeys) ' | grep -vx 'authorizedkeysfile none' | sort",
    )
    .pipe(
      // Older sshds call it by its old name.
      Effect.map(Str.replace("without-password", "prohibit-password")),
      Effect.map((settings) => Str.split(Str.trim(settings), "\n")),
    );

/**
 * Certificates of the run's CA only, never a key or a password; and what the sessions of a deploy need. There is no
 * `authorizedkeysfile`: `sshdSettings` leaves out `none`, as Alpine's sshd does.
 */
export const certificatesOnly: Arr.NonEmptyArray<string> = [
  "allowtcpforwarding local",
  "authenticationmethods publickey",
  "kbdinteractiveauthentication no",
  `kexalgorithms ${postQuantumKex}`,
  "maxsessions 64",
  "passwordauthentication no",
  "permitrootlogin prohibit-password",
  "trustedusercakeys /etc/ssh/infra-as-effect-user-ca.pub",
];

/** The tests of one file, and its Proxmox VE, the stage `name`. */
export const make = (name: string) => {
  const client = Deferred.makeUnsafe<SshClient["Service"]>();
  const ca = Deferred.makeUnsafe<CertificateAuthority["Service"]>();
  const pve = Deferred.makeUnsafe<Check.CheckStage>();
  const dockerConfig = Deferred.makeUnsafe<string>();

  const { test, beforeAll } = Test.make({
    providers: Layer.mergeAll(
      Proxmox.providers(),
      Proxmox.sshProviders(),
      Host.providers(),
      DockerSsh.providers(),
    ).pipe(
      Layer.provide(client.pipe(Deferred.await, Layer.effect(SshClient))),
      Layer.provide(ca.pipe(Deferred.await, Layer.effect(CertificateAuthority))),
      Layer.provide(
        Layer.mergeAll(
          pve.pipe(
            Deferred.await,
            Effect.map((stage) =>
              Effect.succeed({
                endpoint: `${stage.url}/api2/json`,
                tokenId: Redacted.make(stage.tokenId),
                tokenSecret: stage.tokenSecret,
              }),
            ),
            Layer.effect(PveApi.Credentials),
          ),
          pve.pipe(
            Deferred.await,
            Effect.map(Check.requestInit),
            Layer.effect(FetchHttpClient.RequestInit),
          ),
          dockerConfig.pipe(
            Deferred.await,
            Effect.map((directory) => ({ DOCKER_CONFIG: directory })),
            Layer.effect(DockerEnvironment),
          ),
        ),
      ),
      Layer.orDie,
    ),
  });

  const fixture = beforeAll(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stage = yield* Check.stage(name);
      /** Makes the node trust `authority`; the login of a client it certified, and how that reaches the node. */
      const logIn = Effect.fnUntraced(function* (authority: CertificateAuthority["Service"]) {
        const reach = yield* stage.trust(authority);
        const identity = yield* makeIdentity({ principals: ["root"], validity: "2 hours" }).pipe(
          Effect.provideService(CertificateAuthority, authority),
        );
        const ssh = yield* SshClient.make({ identity, user: "root", ...reach });
        return { ssh, reach };
      });
      const authority = yield* CertificateAuthority.makeLocal;
      const { ssh } = yield* logIn(authority);
      const directory = yield* fs.makeTempDirectoryScoped({
        prefix: yield* Owner.prefix("iae-guests-test"),
      });
      const config = path.join(directory, "docker");
      yield* fs.makeDirectory(config);
      yield* Deferred.succeed(dockerConfig, config);
      yield* Deferred.succeed(pve, stage);
      const current: Current = Ref.makeUnsafe({ ca: authority, ssh });
      yield* Deferred.succeed(ca, currentCa(current));
      yield* Deferred.succeed(client, currentSsh(current));
      /**
       * From here on `next` is the CA: the node trusts it, and the providers sign with it and log in with a client it
       * certified, as a deploy after the live switch does. Returns that client.
       */
      const switchCa = Effect.fnUntraced(function* (next: CertificateAuthority["Service"]) {
        const rotated = yield* logIn(next);
        yield* Ref.set(current, { ca: next, ssh: rotated.ssh });
        return { rotated: rotated.ssh, reach: rotated.reach };
      });
      return { stage, ssh, switchCa };
    }),
    Test.installs,
  );

  return { test, fixture };
};
