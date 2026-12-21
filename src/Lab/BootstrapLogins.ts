import * as BunServices from "@effect/platform-bun/BunServices";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Str from "effect/String";
import * as Owner from "../lib/Owner.ts";
import { CertificateAuthority } from "../lib/Ssh/CertificateAuthority.ts";
import { makeIdentity, SshClient, type SshConnectionError } from "../lib/Ssh/SshClient.ts";
import { trustScript } from "./MachineTrust.ts";

export interface BootstrapLoginsProps {
  /** The Proxmox machine, as the stacks name it over SSH. */
  readonly machine: string;
  /** Where it answers SSH. */
  readonly address: string;
  /** @default 22 */
  readonly port?: number;
  /** Its SSH host key (`ssh-ed25519 AAAA…`), pinned. */
  readonly hostKey: string;
  /** The addresses and names of its guests, whose host certificates come from the run's CA. */
  readonly guests: ReadonlyArray<string>;
  /**
   * How long to wait for the owner to make the machine trust the run's CA.
   * @default 30 minutes
   */
  readonly wait?: number;
}

/** A refusal of the run's certificate: the machine doesn't trust the run's CA yet. */
const refused = (error: SshConnectionError) => Str.includes("Permission denied")(error.message);

/**
 * A build from nothing's logins (docs/decisions.md, "Access and secrets"): a temporary SSH CA for this run, and an SSH
 * client certified by it, which trusts the machine's pinned host key and the CA's host certificates on its guests.
 * While the machine refuses the run's certificate, its first command writes `trustScript` to a file, logs the command
 * the owner runs once with a YubiKey, and waits until the machine takes the certificate.
 */
export const bootstrapLogins = (props: BootstrapLoginsProps) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const { machine, address } = props;
      const ca = yield* CertificateAuthority.makeLocal;
      const identity = yield* makeIdentity({ principals: ["root"], validity: "12 hours" }).pipe(
        Effect.provideService(CertificateAuthority, ca),
      );
      const ssh = yield* SshClient.make({
        identity,
        user: "root",
        knownHosts: `${machine} ${props.hostKey}\n@cert-authority ${Arr.join(props.guests, ",")} ${ca.hostCaPublicKey}`,
        aliases: { [machine]: { hostName: address, port: props.port ?? 22 } },
      });

      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({
        prefix: yield* Owner.prefix("iae-machine-trust"),
      });
      const script = path.join(directory, `trust-${machine}.sh`);
      yield* fs.writeFileString(script, trustScript(ca.userCaPublicKey));
      const port = props.port === undefined ? "" : ` -p ${props.port}`;
      const attempts = Math.ceil((props.wait ?? 30 * 60) / 5);
      const login = ssh.exec(machine, "true").pipe(Effect.asVoid);
      // Said once, at the first refusal; then tried every 5 seconds.
      const trusted = yield* Effect.cached(
        login.pipe(
          Effect.catchIf(refused, () =>
            Effect.logWarning(
              `${machine} doesn't trust this run's SSH CA yet. Run once, with your YubiKey:\n` +
                `  ssh${port} root@${address} sh -s < ${script}\n` +
                "This run goes on as soon as it can log in.",
            ).pipe(
              Effect.andThen(
                login.pipe(
                  Effect.retry({
                    while: refused,
                    schedule: Schedule.spaced("5 seconds"),
                    times: attempts,
                  }),
                ),
              ),
            ),
          ),
        ),
      );
      const awaitTrust = (host: string) => (host === machine ? trusted : Effect.void);
      const client: SshClient["Service"] = {
        get config() {
          return ssh.config;
        },
        exec: (host, command, options) =>
          awaitTrust(host).pipe(Effect.andThen(ssh.exec(host, command, options))),
        run: (host, command, options) =>
          awaitTrust(host).pipe(Effect.andThen(ssh.run(host, command, options))),
      };
      return Layer.mergeAll(
        Layer.succeed(CertificateAuthority, ca),
        Layer.succeed(SshClient, client),
      );
    }),
  ).pipe(Layer.provide(BunServices.layer), Layer.orDie);
