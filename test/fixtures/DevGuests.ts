// Dev guests: the local Proxmox node's guests (privileged containers of images/dev-guest) on an internal network,
// searching no domain and publishing no ports, so nothing reaches the lab. This computer reaches them on the
// network's bridge.
import * as Docker from "@alchemy.run/docker";
import * as PveApi from "@distilled.cloud/proxmox";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Process from "../../src/lib/Process.ts";
import { CertificateAuthority } from "../../src/lib/Ssh/CertificateAuthority.ts";
import * as Proxmox from "../../src/providers/Proxmox/index.ts";
import { containerName } from "../../src/providers/Proxmox/Local.ts";
import { defaultGuestCpus, docker, eventually, hex } from "./Docker.ts";
import * as FixtureStack from "./Stack.ts";

export class DevStageError extends Schema.TaggedError<
  DevStageError,
  { readonly brand: unique symbol }
>()("DevStageError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface Guest {
  /** The container's name, unique to the stage; also the guest's hostname. */
  readonly name: string;
  /** The guest's address on the stage network, reachable from this computer. */
  readonly address: string;
}

export interface Stage {
  /** The Docker network the guests share. */
  readonly network: string;
  readonly guests: ReadonlyArray<Guest>;
  /** A `known_hosts` line trusting the host CA for every guest's name and address. */
  readonly knownHosts: string;
}

/** How long a guest's host certificate stays valid. */
const hostCertificateValidity = "1 day";

/**
 * What `script` prints in the guest, trimmed; fails when it exits non-zero. It runs through `docker exec`, without
 * SSH, so what a test observes does not go through the providers. `stdin`, when given, is its standard input.
 */
export const inGuest = Effect.fnUntraced(function* (guest: Guest, script: string, stdin?: string) {
  return yield* stdin === undefined
    ? docker(["exec", guest.name, "sh", "-c", script])
    : docker(["exec", "-i", guest.name, "sh", "-c", script], { stdin });
});

/** How `script` ends in the guest: its exit code and output, whatever the exit code. */
export const execInGuest = Effect.fnUntraced(function* (guest: Guest, script: string) {
  return yield* Process.exec("docker", ["exec", guest.name, "sh", "-c", script]);
});

/** Whether `script` exits 0 in the guest. */
export const succeedsInGuest = Effect.fnUntraced(function* (guest: Guest, script: string) {
  const output = yield* execInGuest(guest, script);
  return output.exitCode === 0;
});

/**
 * Installs `certificate` as the guest's host certificate and waits until sshd presents it.
 * `make` uses it once per guest; tests use it to present a certificate from another CA.
 */
export const installHostCertificate = Effect.fn("Dev.installHostCertificate")(function* (
  guest: Guest,
  certificate: string,
) {
  yield* docker(
    ["exec", "-i", guest.name, "sh", "-c", "cat > /etc/ssh/ssh_host_ed25519_key-cert.pub"],
    { stdin: `${certificate}\n` },
  );
  yield* docker(["exec", guest.name, "rc-service", "--quiet", "sshd", "reload"]);
  // The certificate's key type and blob, as ssh-keyscan -c prints them.
  const expected = Arr.join(Arr.take(Str.split(certificate, " "), 2), " ");
  yield* eventually(
    Process.run("ssh-keyscan", ["-c", "-t", "ed25519", "-T", "2", guest.address]).pipe(
      Effect.flatMap((output) =>
        Arr.some(Str.split(output, "\n"), (line) => Str.trim(line) === expected)
          ? Effect.void
          : DevStageError.make({ message: `${guest.name} does not present its new certificate` }),
      ),
    ),
  );
});

/**
 * Bind-mounts `source` at `target` inside the guest, as Proxmox VE mounts a folder of its machine into a guest:
 * with `idOffset` 100000, ID-mapped as for an unprivileged guest (the machine's 101000 is 1000 at `target`; ids
 * outside the mapping show as nobody). `source`'s parent must be on `/tank`. Closing the scope unmounts it and removes
 * the empty `target`.
 */
export const bindMount = Effect.fn("Dev.bindMount")(function* (
  guest: Guest,
  options: { readonly source: string; readonly target: string; readonly idOffset: number },
) {
  const { source, target, idOffset } = options;
  const idMap = idOffset === 0 ? "" : ` -o X-mount.idmap=b:${idOffset}:0:65536`;
  yield* Effect.acquireRelease(
    docker([
      "exec",
      guest.name,
      "sh",
      "-ec",
      `mkdir -p ${source} ${target} && mount --bind${idMap} ${source} ${target}`,
    ]),
    () =>
      docker(["exec", guest.name, "sh", "-ec", `umount ${target} && rmdir ${target}`]).pipe(
        Effect.orDie,
      ),
  );
});

/** Default per-guest memory limit: enough for DinD services without claiming all host RAM. */
const defaultMemoryMb = 1024;

/**
 * Starts `guests` dev guests (at least one) as the fixture stack `name` (test/fixtures/Stack.ts), ready for SSH with
 * the `CertificateAuthority`'s certificates, dockerd running. Closing the scope removes them; after a killed run, the
 * next run of the same name does. Stages that may run at once need names of their own.
 */
export const make = Effect.fn("Dev.make")(
  function* (options: {
    readonly name: string;
    readonly guests: number;
    readonly cores?: number;
    readonly memory?: number;
  }) {
    const ca = yield* CertificateAuthority;
    const cores = options.cores ?? (yield* defaultGuestCpus);
    const worktree = yield* FixtureStack.worktree;
    const id = hex(Hash.string(options.name));
    const network = `iae-dev-${worktree}-${id}`;
    // In every guest's container name, with the vmid: unique per checkout and stage.
    const node = `d${worktree}${id}`;

    const stack = yield* FixtureStack.make(
      `dev-guests-${options.name}`,
      Layer.mergeAll(
        Docker.providers(),
        Proxmox.providers().pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(Proxmox.LocalNodeOptions, { network }),
              // The local providers never call Proxmox VE.
              Layer.succeed(PveApi.Credentials, Effect.die("the dev stage has no Proxmox VE")),
            ),
          ),
        ),
      ),
    );
    const deployed = yield* stack.deployOnSubnet((subnet) =>
      Effect.gen(function* () {
        const bridge = yield* Docker.Network("network", {
          name: network,
          internal: true,
          ipam: { config: [{ subnet }] },
        });
        return yield* Effect.forEach(
          Arr.makeBy(options.guests, (index) => index),
          (index) => {
            const vmid = 101 + index;
            return Proxmox.Lxc(`guest-${index + 1}`, {
              node,
              vmid,
              hostname: containerName({ node, vmid }),
              template: "local:vztmpl/dev-guest",
              cores,
              memory: options.memory ?? defaultMemoryMb,
              disk: 1,
              // The bridge orders the guest after the network it joins (`LocalNodeOptions`).
              network: { bridge: bridge.name, address: "dhcp" },
            }).pipe(RemovalPolicy.destroy());
          },
          { concurrency: "unbounded" },
        );
      }),
    );

    const ready = Effect.fnUntraced(function* (attributes: Proxmox.LxcAttributes) {
      const name = containerName(attributes);
      const address = yield* Effect.fromNullishOr(attributes.address).pipe(
        Effect.mapError(() => DevStageError.make({ message: `${name} has no address` })),
      );
      const guest: Guest = { name, address };

      // Booted: sshd has made its host key, dockerd answers.
      yield* eventually(
        docker(["exec", name, "sh", "-c", "rc-service --quiet sshd status && docker info"]),
      );
      yield* docker(["exec", "-i", name, "sh", "-c", "cat > /etc/ssh/user_ca.pub"], {
        stdin: `${ca.userCaPublicKey}\n`,
      });
      const hostKey = yield* docker(["exec", name, "cat", "/etc/ssh/ssh_host_ed25519_key.pub"]);
      const certificate = yield* ca.signHostKey({
        publicKey: hostKey,
        principals: [name, address],
        validity: hostCertificateValidity,
      });
      yield* installHostCertificate(guest, certificate);
      return guest;
    });

    const guests = yield* Effect.forEach(deployed, ready, { concurrency: "unbounded" });
    const patterns = Arr.join(
      Arr.flatMap(guests, (guest) => [guest.name, guest.address]),
      ",",
    );
    const stage: Stage = {
      network,
      guests,
      knownHosts: `@cert-authority ${patterns} ${ca.hostCaPublicKey}`,
    };
    return stage;
  },
  Effect.mapError((cause) =>
    Schema.is(DevStageError)(cause)
      ? cause
      : DevStageError.make({ message: `dev stage: ${cause.message}`, cause }),
  ),
);
