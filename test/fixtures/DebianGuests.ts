// Debian dev guests: privileged containers of images/dev-guest-debian, systemd as PID 1, on an internal network like
// DevGuests'. They stand in for the lab's Debian machines and guests (the Proxmox machines, pdm, interloper).
import * as Docker from "@alchemy.run/docker";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Hash from "effect/Hash";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Process from "../../src/lib/Process.ts";
import { CertificateAuthority } from "../../src/lib/Ssh/CertificateAuthority.ts";
import { DevStageError, type Guest, type Stage } from "./DevGuests.ts";
import { addressOn, docker, eventually, hex } from "./Docker.ts";
import * as FixtureStack from "./Stack.ts";

/**
 * Starts `guests` Debian guests on an internal network as the fixture stack `name` (test/fixtures/Stack.ts), ready
 * for SSH with the `CertificateAuthority`'s certificates. Closing the scope removes them; after a killed run, the next
 * run of the same name does. Stages that may run at once need names of their own.
 */
export const make = Effect.fn("Debian.make")(
  function* (options: { readonly name: string; readonly guests: number }) {
    const ca = yield* CertificateAuthority;
    const prefix = `iae-deb-${yield* FixtureStack.worktree}-${hex(Hash.string(options.name))}`;
    // Run by ID, untagged: another checkout building a different image at the same time changes nothing here.
    const image = yield* docker([
      "build",
      "--quiet",
      `${FixtureStack.root}/images/dev-guest-debian`,
    ]);

    const stack = yield* FixtureStack.make(`debian-guests-${options.name}`, Docker.providers());
    const containers = yield* stack.deployOnSubnet((subnet) =>
      Effect.gen(function* () {
        const bridge = yield* Docker.Network("network", {
          name: prefix,
          internal: true,
          ipam: { config: [{ subnet }] },
        });
        return yield* Effect.forEach(
          Arr.makeBy(options.guests, (index) => index),
          (index) => {
            const name = `${prefix}-${index + 1}`;
            return Docker.Container(`guest-${index + 1}`, {
              name,
              image,
              hostname: name,
              privileged: true,
              networks: [{ name: bridge.name }],
              dnsSearch: ["."],
              start: true,
            });
          },
          { concurrency: "unbounded" },
        );
      }),
    );

    const ready = Effect.fnUntraced(function* (name: string) {
      const address = yield* addressOn(name, prefix);
      // Booted: sshd has made its host key and runs.
      yield* eventually(docker(["exec", name, "systemctl", "is-active", "--quiet", "ssh"]), {
        every: "250 millis",
      });
      yield* docker(["exec", "-i", name, "sh", "-c", "cat > /etc/ssh/user_ca.pub"], {
        stdin: `${ca.userCaPublicKey}\n`,
      });
      const hostKey = yield* docker(["exec", name, "cat", "/etc/ssh/ssh_host_ed25519_key.pub"]);
      const certificate = yield* ca.signHostKey({
        publicKey: hostKey,
        principals: [name, address],
        validity: "1 day",
      });
      yield* docker(
        ["exec", "-i", name, "sh", "-c", "cat > /etc/ssh/ssh_host_ed25519_key-cert.pub"],
        { stdin: `${certificate}\n` },
      );
      yield* docker(["exec", name, "systemctl", "reload", "ssh"]);
      const expected = Arr.join(Arr.take(Str.split(certificate, " "), 2), " ");
      yield* eventually(
        Process.run("ssh-keyscan", ["-c", "-t", "ed25519", "-T", "2", address]).pipe(
          Effect.flatMap((output) =>
            Arr.some(Str.split(output, "\n"), (line) => Str.trim(line) === expected)
              ? Effect.void
              : DevStageError.make({ message: `${name} does not present its certificate` }),
          ),
        ),
        { every: "250 millis" },
      );
      const guest: Guest = { name, address };
      return guest;
    });

    const guests = yield* Effect.forEach(containers, (container) => ready(container.name), {
      concurrency: "unbounded",
    });
    const patterns = Arr.join(
      Arr.flatMap(guests, (guest) => [guest.name, guest.address]),
      ",",
    );
    const stage: Stage = {
      network: prefix,
      guests,
      knownHosts: `@cert-authority ${patterns} ${ca.hostCaPublicKey}`,
    };
    return stage;
  },
  Effect.mapError((cause) =>
    Schema.is(DevStageError)(cause)
      ? cause
      : DevStageError.make({ message: `Debian stage: ${cause.message}`, cause }),
  ),
);
