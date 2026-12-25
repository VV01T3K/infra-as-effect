// Debian dev guests: privileged containers of images/dev-guest-debian, systemd as PID 1, on an internal network like
// DevGuests'. They stand in for the lab's Debian machines and guests (the Proxmox machines, pdm, interloper).
import { fileURLToPath } from "node:url";
import * as Docker from "@alchemy.run/docker";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Hash from "effect/Hash";
import * as Schema from "effect/Schema";
import * as DockerImage from "../../src/lib/DockerImage.ts";
import { CertificateAuthority } from "../../src/lib/Ssh/CertificateAuthority.ts";
import { DevStageError, type Guest, setupHostSsh, type Stage } from "./DevGuests.ts";
import { addressOn, defaultGuestCpus, docker, eventually, hex } from "./Docker.ts";
import * as FixtureStack from "./Stack.ts";

const imageDirectory = fileURLToPath(new URL("../../images/dev-guest-debian", import.meta.url));

/** Default per-guest memory limit: enough for systemd, apt, PDM and Tailscale without claiming all host RAM. */
const defaultMemory = "1024m";

/**
 * Starts `guests` Debian guests on an internal network as the fixture stack `name` (test/fixtures/Stack.ts), ready
 * for SSH with the `CertificateAuthority`'s certificates. Closing the scope removes them; after a killed run, the next
 * run of the same name does. Stages that may run at once need names of their own.
 */
export const make = Effect.fn("Debian.make")(
  function* (options: {
    readonly name: string;
    readonly guests: number;
    readonly cpus?: number;
    readonly memory?: string;
  }) {
    const ca = yield* CertificateAuthority;
    const cpus = options.cpus ?? (yield* defaultGuestCpus);
    const prefix = `iae-deb-${yield* FixtureStack.worktree}-${hex(Hash.string(options.name))}`;
    // Built once per content hash and run by ID, so concurrent checkouts never collide.
    const image = yield* DockerImage.buildOnce({
      name: "dev-guest-debian",
      directory: imageDirectory,
    });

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
            const memory = options.memory ?? defaultMemory;
            return Docker.Container(`guest-${index + 1}`, {
              name,
              image,
              hostname: name,
              privileged: true,
              cpus,
              memory,
              memorySwap: memory,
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
      const guest: Guest = { name, address };
      // Booted: sshd has made its host key and runs.
      yield* eventually(docker(["exec", name, "systemctl", "is-active", "--quiet", "ssh"]), {
        every: "250 millis",
        container: name,
      });
      yield* setupHostSsh(guest, ["systemctl", "reload", "ssh"]);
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
