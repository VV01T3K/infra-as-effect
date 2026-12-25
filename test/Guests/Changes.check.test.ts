/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// What changes under running guests as the lab is built: their DNS servers, and the CA they and the node trust.
import { expect } from "bun:test";
import { adopt } from "alchemy/AdoptPolicy";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Str from "effect/String";
import * as Guests from "../../src/Guests/index.ts";
import { MachineTrust } from "../../src/Lab/MachineTrust.ts";
import * as Process from "../../src/lib/Process.ts";
import { CertificateAuthority } from "../../src/lib/Ssh/CertificateAuthority.ts";
import { makeIdentity, SshClient } from "../../src/lib/Ssh/SshClient.ts";
import type { CheckStage } from "../fixtures/ProxmoxVe.ts";
import * as Check from "./check.ts";

const { test, fixture } = Check.make("guest-changes");

/** The SHA256 fingerprint of an OpenSSH public key, as `ssh-keygen -L` names a certificate's signer. */
const fingerprint = (publicKey: string) =>
  Process.run("ssh-keygen", ["-l", "-f", "-"], { stdin: publicKey }).pipe(
    Effect.map((line) => Arr.getUnsafe(Str.split(line, " "), 1)),
  );

/** A change of its DNS servers reaches `live` at once; `plain` keeps the default and restarts for one. */
const live = { vmid: 300, address: "10.0.2.30" };
const plain = { vmid: 301, address: "10.0.2.31" };

const guests = (stage: CheckStage, nameserver: string) =>
  Effect.gen(function* () {
    const guest = (id: string, { vmid, address }: typeof live) => ({
      machine: stage.node,
      names: [address],
      node: stage.node,
      vmid,
      hostname: id,
      template: stage.template,
      memory: 256,
      disk: 1,
      network: Check.network(address),
      nameservers: [nameserver],
    });
    const first = yield* Guests.lxc("live", { ...guest("live", live), liveDns: true });
    const second = yield* Guests.lxc("plain", guest("plain", plain));
    return { live: first.host, plain: second.host };
  }).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "destroy"));

/** What `read` gives of each. */
const both = <A, E, R>(read: (vmid: number) => Effect.Effect<A, E, R>) =>
  Effect.all([read(live.vmid), read(plain.vmid)], { concurrency: "unbounded" });

test.provider(
  "other DNS servers reach a guest without a restart where it asks for that, and another CA replaces the one before on guests and node",
  (stack) =>
    Effect.gen(function* () {
      const { stage, ssh, switchCa } = yield* fixture;
      const set = yield* stack.deploy(guests(stage, stage.nodeAddress));
      expect(set).toEqual({ live: live.address, plain: plain.address });

      // Another DNS server: the guest with `liveDns` takes it at once, without a restart, as the first build's public
      // DNS gives way to the lab's own; the other restarts for it.
      /** When the guest's init started, in ticks since the node booted. */
      const started = (vmid: number) =>
        ssh.run(stage.node, `lxc-attach -n ${vmid} -- cut -d ' ' -f 22 /proc/1/stat`);
      const resolvers = (vmid: number) =>
        ssh
          .run(stage.node, `lxc-attach -n ${vmid} -- grep ^nameserver /etc/resolv.conf`)
          .pipe(Effect.map(Str.trim));
      const before = yield* both(started);
      const other = guests(stage, "10.0.2.99");
      yield* stack.deploy(other);
      const after = yield* both(started);
      const servers = yield* both(resolvers);
      expect(servers).toEqual(["nameserver 10.0.2.99", "nameserver 10.0.2.99"]);
      expect(after[0]).toBe(before[0]);
      expect(after[1]).not.toBe(before[1]);
      const settled = yield* stack.plan(other);
      expect(Check.changes(settled)).toEqual({});

      // The CA changes, as the live bootstrap's temporary one gives way to OpenBao's: the next deploy signs every guest
      // again, and each trusts only the new CA for logins and presents a host certificate from it, which the new
      // client checks.
      const next = yield* CertificateAuthority.makeLocal;
      const { rotated, reach } = yield* switchCa(next);
      yield* stack.deploy(other);
      const hostCa = yield* fingerprint(next.hostCaPublicKey);
      for (const guest of [live, plain]) {
        const trusted = yield* rotated.run(
          guest.address,
          "cat /etc/ssh/infra-as-effect-user-ca.pub",
        );
        expect(Str.trim(trusted)).toBe(next.userCaPublicKey);
        const certificate = yield* rotated.run(
          guest.address,
          "ssh-keygen -L -f /etc/ssh/ssh_host_ed25519_key-cert.pub",
        );
        expect(certificate).toContain(`Signing CA: ED25519 ${hostCa}`);
      }

      // The node moves on to OpenBao's CA, a third one here, through `MachineTrust`: it takes over the file the
      // owner's script made (the stage's `trust` runs it). Then the third CA's certificates log in as root and the
      // one before's are refused.
      yield* stack.destroy();
      const third = yield* CertificateAuthority.makeLocal;
      const moved = MachineTrust("node-trust", {
        host: stage.node,
        userCaPublicKey: third.userCaPublicKey,
      }).pipe(adopt(true));
      const trust = yield* stack.deploy(moved);
      expect(trust.userCaPublicKey).toBe(third.userCaPublicKey);
      const loginWith = (authority: CertificateAuthority["Service"]) =>
        Effect.gen(function* () {
          const identity = yield* makeIdentity({ principals: ["root"], validity: "10 minutes" });
          const fresh = yield* SshClient.make({ identity, user: "root", ...reach });
          return yield* fresh.run(stage.node, "hostname");
        }).pipe(Effect.provideService(CertificateAuthority, authority), Effect.scoped);
      const hostname = yield* loginWith(third);
      expect(Str.trim(hostname)).toBe(stage.node);
      const refused = yield* Effect.flip(loginWith(next));
      expect(refused.message).toContain("Permission denied (publickey");
      // Taken over and settled: nothing to change.
      const unchanged = yield* stack.plan(moved);
      expect(Check.changes(unchanged)).toEqual({});
    }).pipe(Effect.scoped),
);
