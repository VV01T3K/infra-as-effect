// The dev stage (docs/plan.md, "Stages"): guests are privileged Docker containers of images/dev-guest on this
// computer. `make` starts them and returns them ready for SSH; closing its scope removes them.
//
// Nothing here reaches the lab: the guests' network is internal (no route out, and Docker's DNS answers only the
// network's own names), they search no domain, and they publish no ports. This computer reaches them on the
// network's bridge.
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Hash from "effect/Hash";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Str from "effect/String";
import * as Owner from "../Owner.ts";
import * as Process from "../Process.ts";
import { CertificateAuthority } from "../Ssh/CertificateAuthority.ts";

export class DevStageError extends Schema.TaggedError<
  DevStageError,
  { readonly brand: unique symbol }
>()("DevStageError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface Guest {
  /** The container's name, unique to this run; also the guest's hostname. */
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

/** Every container and network of a run carries this label, with the run's prefix as value. */
const label = "infra-as-effect.stage";

/** How long a guest's host certificate stays valid. */
const hostCertificateValidity = "1 day";

const docker = (args: ReadonlyArray<string>, options?: { readonly stdin?: string }) =>
  Process.run("docker", args, options).pipe(Effect.map(Str.trim));

/** Retries `effect` every quarter second until it succeeds or a minute has passed. */
const eventually = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.retry(effect, {
    schedule: Schedule.spaced("250 millis").pipe(Schedule.upTo({ duration: "60 seconds" })),
  });

const hex = (n: number) => Str.padStart((n >>> 0).toString(16), 8, "0");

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

/**
 * Starts `guests` dev guests (at least one) on a network of their own, each with a host certificate from the
 * `CertificateAuthority` and its user CA installed, sshd and dockerd running. Closing the scope removes the
 * guests, their volumes and the network; if the process is killed first, the next run's stage removes them
 * (`Owner.sweep`).
 */
export const make = Effect.fn("Dev.make")(
  function* (options: { readonly guests: number }) {
    const path = yield* Path.Path;
    const ca = yield* CertificateAuthority;
    const root = path.resolve(import.meta.dirname, "../..");

    // Unique per worktree (its path) and per run, so parallel runs never share a name.
    const run = yield* Random.nextIntBetween(0, 0xffffffff);
    const prefix = `iae-dev-${hex(Hash.string(root))}-${hex(run)}`;
    const labels = [
      "--label",
      `${label}=${prefix}`,
      "--label",
      `${Owner.label}=${yield* Owner.labelValue}`,
    ];
    // What killed runs left: their finalizers never ran.
    yield* Owner.sweep;

    // Run by ID, untagged: another worktree building a different image at the same time changes nothing here.
    const image = yield* docker(["build", "--quiet", path.join(root, "images/dev-guest")]);

    // Released in reverse order whatever the caller's scope does: the guests before the network they are on.
    const outer = yield* Scope.Scope;
    const scope = yield* Scope.fork(outer, "sequential");

    const network = yield* Effect.acquireRelease(
      docker(["network", "create", "--internal", ...labels, prefix]).pipe(Effect.as(prefix)),
      (name) => docker(["network", "rm", name]).pipe(Effect.orDie),
    ).pipe(Scope.provide(scope));

    const start = Effect.fnUntraced(function* (index: number) {
      const name = `${prefix}-${index + 1}`;
      yield* Effect.acquireRelease(
        docker([
          "create",
          "--privileged",
          ...labels,
          "--name",
          name,
          "--hostname",
          name,
          "--network",
          network,
          "--dns-search",
          ".",
          // Docker's data inside the guest: overlayfs cannot hold it.
          "--mount",
          "type=volume,destination=/var/lib/docker",
          // Stands in for the NAS pool (`tank`): a filesystem that ID-mapped bind mounts work on (`bindMount`).
          "--mount",
          "type=volume,destination=/tank",
          image,
        ]),
        () => docker(["rm", "--force", "--volumes", name]).pipe(Effect.orDie),
      );
      yield* docker(["start", name]);
      const address = yield* docker([
        "inspect",
        "--format",
        `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`,
        name,
      ]);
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

    const guests = yield* Effect.forEach(
      Arr.makeBy(options.guests, (index) => index),
      start,
      { concurrency: "unbounded" },
    ).pipe(Scope.provide(scope));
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
