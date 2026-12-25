/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// PDM's access on a real Proxmox VE (the check stage) and PDM itself on a Debian guest, wired as in the lab: the
// remote gets the token the access made and the check stage's certificate fingerprint. The check stage joins the
// guest's internal network, so PDM reaches that Proxmox VE with them.
import { expect } from "bun:test";
import * as Proxmox from "@distilled.cloud/proxmox";
import * as Access from "@distilled.cloud/proxmox/access";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Str from "effect/String";
import * as Owner from "../../src/lib/Owner.ts";
import * as Process from "../../src/lib/Process.ts";
import { Pdm, PdmAccess, privileges } from "../../src/Pdm/index.ts";
import * as Host from "../../src/providers/Host/index.ts";
import * as PdmProvider from "../../src/providers/Pdm/index.ts";
import * as ProxmoxProvider from "../../src/providers/Proxmox/index.ts";
import * as Debian from "../fixtures/DebianGuests.ts";
import * as Dev from "../fixtures/DevGuests.ts";
import { docker } from "../fixtures/Docker.ts";
import * as Test from "../fixtures/Harness.ts";
import { actions } from "../fixtures/Plan.ts";
import * as Check from "../fixtures/ProxmoxVe.ts";
import * as Tls from "../fixtures/Tls.ts";

const harness = Dev.sshHarness();
const pveReady = Deferred.makeUnsafe<Check.CheckStage>();

const credentials = (pve: Check.CheckStage, tokenId: string, tokenSecret: Redacted.Redacted) => ({
  endpoint: `${pve.url}/api2/json`,
  tokenId: Redacted.make(tokenId),
  tokenSecret,
});

const connection = Layer.mergeAll(
  pveReady.pipe(
    Deferred.await,
    Effect.map((pve) => Effect.succeed(credentials(pve, pve.tokenId, pve.tokenSecret))),
    Layer.effect(Proxmox.Credentials),
  ),
  pveReady.pipe(
    Deferred.await,
    Effect.map(Check.requestInit),
    Layer.effect(FetchHttpClient.RequestInit),
  ),
);

const { test, beforeAll } = Test.make({
  providers: Layer.mergeAll(
    Host.providers().pipe(Layer.provide(harness.ssh)),
    PdmProvider.providers().pipe(Layer.provide(harness.ssh)),
    ProxmoxProvider.providers().pipe(Layer.provide(connection)),
  ),
  sidecar: false,
});

const fixture = beforeAll(
  Effect.gen(function* () {
    const [pve, { stage }] = yield* Effect.all(
      [Check.stage("pdm"), harness.start(Debian.make({ name: "pdm", guests: 1 }))],
      { concurrency: "unbounded" },
    );
    yield* Deferred.succeed(pveReady, pve);
    const guest = yield* Effect.fromOption(Arr.get(stage.guests, 0));
    // The PDM guest joins the check stage's internal network so PDM reaches Proxmox VE's API there: incoming QEMU
    // hostfwds bind only to the stage's own network address, never the shared package-mirror bridge.
    yield* Effect.acquireRelease(docker(["network", "connect", pve.network, guest.name]), () =>
      docker(["network", "disconnect", pve.network, guest.name]).pipe(Effect.orDie),
    );
    const pveAddress = pve.address;
    const http = yield* HttpClient.HttpClient;
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({
      prefix: yield* Owner.prefix("iae-pdm-test"),
    });
    yield* Tls.makeCa(directory);
    const tls = yield* Tls.certificate({
      directory,
      name: "pdm.example.test",
      addresses: [guest.address],
    });
    return { guest, pve, http, pveAddress, tls, ca: `${directory}/ca.pem` };
  }),
);

const rootPassword = "a-test-password-for-pdm";
const newRootPassword = "another-test-password-for-pdm";

/** `password`'s SHA-512 crypt hash, as the stack reads it from OpenBao. */
const sha512Crypt = (password: string) =>
  Process.run("openssl", ["passwd", "-6", "-stdin"], { stdin: password }).pipe(
    Effect.map((hash) => Redacted.make(Str.trim(hash))),
  );

/** GET on PDM's API as root, logged in with root's password (PDM sets its ticket as a cookie). */
const pdmGet = (guest: Dev.Guest, path: string, password = rootPassword) =>
  Effect.gen(function* () {
    const jar = yield* Process.run("mktemp", []).pipe(Effect.map(Str.trim));
    const loggedIn = yield* Process.run("curl", [
      "-sk",
      "--max-time",
      "10",
      "-c",
      jar,
      "-o",
      "/dev/null",
      "-w",
      "%{http_code}",
      "--data-urlencode",
      "username=root@pam",
      "--data-urlencode",
      `password=${password}`,
      `https://${guest.address}:8443/api2/json/access/ticket`,
    ]);
    expect(loggedIn).toBe("200");
    return yield* Process.run("curl", [
      "-sk",
      "--max-time",
      "60",
      "-b",
      jar,
      `https://${guest.address}:8443/api2/json${path}`,
    ]).pipe(Effect.ensuring(Process.run("rm", ["-f", jar]).pipe(Effect.ignore)));
  });

const lab = (
  host: string,
  address: string,
  fingerprint: string,
  rootPasswordHash: Redacted.Redacted,
  tls: Tls.Certificate,
) =>
  Effect.gen(function* () {
    const torus = yield* PdmAccess("torus-access");
    yield* Pdm("pdm", {
      guest: { host },
      tls: { certificate: tls.certificate, key: tls.key },
      rootPasswordHash,
      machines: { torus: { address, fingerprint, token: torus } },
    });
    return { authid: torus.authid, secret: torus.secret };
  });

test.provider(
  "PDM's access on Proxmox VE and PDM on its guest: the remote holds the token, the token sees what PDM needs, all of it goes with the stack",
  (stack) =>
    Effect.gen(function* () {
      const { guest, pve, http, pveAddress, tls, ca } = yield* fixture;
      const asRoot = <A, E>(
        effect: Effect.Effect<A, E, Proxmox.Credentials | HttpClient.HttpClient>,
      ) =>
        effect.pipe(
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.provideService(
            Proxmox.Credentials,
            Effect.succeed(credentials(pve, pve.tokenId, pve.tokenSecret)),
          ),
          Effect.provideService(FetchHttpClient.RequestInit, Check.requestInit(pve)),
        );
      yield* stack.destroy();
      const hash = yield* sha512Crypt(rootPassword);
      const lab1 = lab(guest.address, pveAddress, pve.fingerprint, hash, tls);

      const deployed = yield* stack.deploy(lab1);
      expect(deployed.authid).toBe("pdm@pve!pdm");

      // On Proxmox VE: the token sees exactly the role's privileges on /, and logs in.
      const permissions = yield* Access.getAccessPermissions({ path: "/" }).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provideService(
          Proxmox.Credentials,
          Effect.succeed(credentials(pve, deployed.authid, deployed.secret)),
        ),
        Effect.provideService(FetchHttpClient.RequestInit, Check.requestInit(pve)),
      );
      const held: ReadonlyArray<string> = Record.keys(permissions["/"] ?? {});
      expect(Arr.sort(held, Order.String)).toEqual(Arr.sort(privileges, Order.String));

      // On PDM's guest: the remote, its token, the paid source off, the services running, root's password set.
      const remotes = yield* Dev.inGuest(
        guest,
        "proxmox-datacenter-manager-admin remote list --output-format json",
      );
      expect(remotes).toBe(
        `[{"authid":"pdm@pve!pdm","id":"torus","nodes":["${pveAddress},fingerprint=${Str.toUpperCase(pve.fingerprint)}"],"token":"","type":"pve"}]`,
      );
      const token = yield* Dev.inGuest(
        guest,
        "awk '$1 == \"token\" { print $2 }' /etc/proxmox-datacenter-manager/remotes.shadow",
      );
      expect(token).toBe(Redacted.value(deployed.secret));
      const sources = yield* Dev.inGuest(
        guest,
        // apt reads only these: dpkg leaves the package's own copy beside ours as .dpkg-dist.
        "for f in $(grep -l enterprise.proxmox.com /etc/apt/sources.list.d/*.sources /etc/apt/sources.list.d/*.list 2>/dev/null); do grep -H '^Enabled:' $f || echo \"$f enabled\"; done",
      );
      expect(sources).toBe("/etc/apt/sources.list.d/pdm-enterprise.sources:Enabled: no");
      const services = yield* Dev.inGuest(
        guest,
        "systemctl is-active proxmox-datacenter-api proxmox-datacenter-privileged-api",
      );
      expect(services).toBe("active\nactive");
      // Its web UI shows the certificate it was given.
      const page = yield* Process.run("curl", [
        "-s",
        "--fail",
        "--max-time",
        "10",
        "--cacert",
        ca,
        `https://${guest.address}:8443/`,
      ]);
      expect(page).toContain("Proxmox Datacenter Manager");
      // root logs in to PDM with its password; PDM reaches the machine with the token, trusting its certificate by the
      // fingerprint.
      const nodes = yield* pdmGet(guest, "/pve/remotes/torus/nodes");
      expect(nodes).toContain(`"node":"${pve.node}"`);

      const again = yield* stack.plan(lab1);
      expect(Arr.dedupe(Record.values(actions(again)))).toEqual(["noop"]);

      // root's password changed by hand: the plan sees it, the deploy sets it back.
      yield* Dev.inGuest(guest, "echo root:changed-by-hand | chpasswd");
      const changed = yield* stack.plan(lab1);
      expect(actions(changed)).toMatchObject({ "pdm/root-password-set": "update" });
      yield* stack.deploy(lab1);
      yield* pdmGet(guest, "/version");

      // A token made anew on the machine reaches PDM in the same deploy.
      yield* asRoot(
        Access.deleteAccessUsersByUseridTokenByTokenid({ userid: "pdm@pve", tokenid: "pdm" }),
      );
      const renewed = yield* stack.deploy(lab1);
      expect(renewed.secret.pipe(Redacted.value)).not.toBe(deployed.secret.pipe(Redacted.value));
      const newToken = yield* Dev.inGuest(
        guest,
        "awk '$1 == \"token\" { print $2 }' /etc/proxmox-datacenter-manager/remotes.shadow",
      );
      expect(newToken).toBe(Redacted.value(renewed.secret));
      const nodesAfter = yield* pdmGet(guest, "/pve/remotes/torus/nodes");
      expect(nodesAfter).toContain(`"node":"${pve.node}"`);

      // Another certificate than the machine shows: PDM is told of it, and refuses the machine.
      const otherFingerprint = Arr.join(Arr.replicate("00", 32), ":");
      yield* stack.deploy(lab(guest.address, pveAddress, otherFingerprint, hash, tls));
      const refused = yield* pdmGet(guest, "/pve/remotes/torus/nodes");
      expect(refused).toContain("does not match the stored fingerprint");

      // A new password: only its hash reaches the guest, and root logs in with it.
      const newHash = yield* sha512Crypt(newRootPassword);
      yield* stack.deploy(lab(guest.address, pveAddress, pve.fingerprint, newHash, tls));
      yield* pdmGet(guest, "/version", newRootPassword);
      const shadow = yield* Dev.inGuest(guest, "getent shadow root | cut -d: -f2");
      expect(shadow).toBe(Redacted.value(newHash));
      const files = yield* Dev.inGuest(
        guest,
        `grep -rlF ${newRootPassword} /etc /root /var/lib 2>/dev/null || true`,
      );
      expect(files).toBe("");

      yield* stack.destroy();
      const left = yield* Dev.inGuest(
        guest,
        "proxmox-datacenter-manager-admin remote list --output-format json",
      );
      expect(left).toBe("[]");
      const users = yield* asRoot(Access.getAccessUsers({}));
      expect(Arr.some(users, (user) => user.userid === "pdm@pve")).toBe(false);
      const roles = yield* asRoot(Access.getAccessRoles({}));
      expect(Arr.some(roles, (role) => role.roleid === "PDM")).toBe(false);
    }),
);

const token = (comment: string) =>
  Effect.gen(function* () {
    const made = yield* ProxmoxProvider.ApiToken("token", {
      userid: "root@pam",
      tokenid: "settings",
      privsep: true,
      comment,
    });
    return { secret: made.secret };
  });

test.provider("a token's settings change in place and its secret stays", (stack) =>
  Effect.gen(function* () {
    const { pve, http } = yield* fixture;
    yield* stack.destroy();
    const first = yield* stack.deploy(token("first"));
    const second = yield* stack.deploy(token("second"));
    expect(second.secret.pipe(Redacted.value)).toBe(first.secret.pipe(Redacted.value));
    const users = yield* Access.getAccessUsers({ full: 1 }).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.provideService(
        Proxmox.Credentials,
        Effect.succeed(credentials(pve, pve.tokenId, pve.tokenSecret)),
      ),
      Effect.provideService(FetchHttpClient.RequestInit, Check.requestInit(pve)),
    );
    const root = Arr.findFirst(users, (user) => user.userid === "root@pam");
    const settings = Option.flatMap(root, (user) =>
      Arr.findFirst(user.tokens ?? [], (entry) => entry.tokenid === "settings"),
    );
    expect(Option.getOrUndefined(settings)?.comment).toBe("second");
    yield* stack.destroy();
  }),
);
