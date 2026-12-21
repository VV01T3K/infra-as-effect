// A build from nothing's logins on Proxmox VE in QEMU (test/fixtures/ProxmoxVe.ts): the run's first command on a
// machine that doesn't trust its CA waits, and goes on once the owner's script (the stage's `trust` runs it) is done.
import { expect } from "bun:test";
import * as Test from "@alchemy.run/test/Bun";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Str from "effect/String";
import { bootstrapLogins } from "../../src/Lab/BootstrapLogins.ts";
import { CertificateAuthority } from "../../src/lib/Ssh/CertificateAuthority.ts";
import { SshClient } from "../../src/lib/Ssh/SshClient.ts";
import * as Check from "../fixtures/ProxmoxVe.ts";

const { test } = Test.make({ providers: Layer.empty });

test(
  "the run's first command on the machine waits until the machine trusts the run's CA, then logs in with its certificate",
  Effect.gen(function* () {
    const stage = yield* Check.stage("bootstrap-logins");
    const context = yield* Layer.build(
      bootstrapLogins({
        machine: stage.node,
        address: stage.address,
        hostKey: stage.hostKey,
        guests: [],
        wait: 300,
      }),
    );
    const ssh = Context.get(context, SshClient);
    const ca = Context.get(context, CertificateAuthority);

    const login = yield* Effect.forkScoped(ssh.run(stage.node, "hostname"));
    yield* Effect.sleep("8 seconds");
    // Still waiting: the machine refuses the run's certificate.
    expect(login.pollUnsafe()).toBeUndefined();

    yield* stage.trust(ca);
    const hostname = yield* Fiber.join(login);
    expect(Str.trim(hostname)).toBe(stage.node);
  }).pipe(Effect.scoped),
  { timeout: 10 * 60_000 },
);
