import * as BunServices from "@effect/platform-bun/BunServices";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import { CertificateAuthority } from "../lib/Ssh/CertificateAuthority.ts";
import { makeIdentity, SshClient } from "../lib/Ssh/SshClient.ts";
import { OpenBaoClient } from "../providers/OpenBao/Client.ts";
import { Credentials } from "../providers/OpenBao/Credentials.ts";

/** What SSH logs in to, and whose keys it trusts there. */
export interface Reach {
  /** The Proxmox machines, as the stacks name them over SSH, each with its host key (`ssh-ed25519 AAAA…`) pinned. */
  readonly machines: Readonly<
    Record<
      string,
      {
        readonly address: string;
        /** @default 22 */ readonly port?: number;
        readonly hostKey: string;
      }
    >
  >;
  /** The names and addresses of the guests, whose host certificates come from the CA. */
  readonly guests: ReadonlyArray<string>;
  /** The machine guests are reached through, where this computer has no route to them. */
  readonly jump?: string;
}

/** The SSH engines and roles of OpenBao that sign for the stacks (`Access` makes them). */
export const signers = {
  user: { mount: "ssh-user", role: "deploy" },
  host: { mount: "ssh-host", role: "guests" },
} as const;

/** How long a stack's login lasts: longer than any deploy. */
export const loginValidity = "3 hours";

/** An SSH client that logs in as root with a certificate from `ca`, for the enclosing scope. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- one value for each of two things, neither piped.
export const connect = (reach: Reach, ca: CertificateAuthority["Service"]) =>
  Effect.gen(function* () {
    const identity = yield* makeIdentity({ principals: ["root"], validity: loginValidity }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );
    const machines = Record.toEntries(reach.machines);
    return yield* SshClient.make({
      identity,
      user: "root",
      knownHosts: Arr.join(
        [
          ...Arr.map(machines, ([name, machine]) => `${name} ${machine.hostKey}`),
          `@cert-authority ${Arr.join(reach.guests, ",")} ${ca.hostCaPublicKey}`,
        ],
        "\n",
      ),
      aliases: Record.map(reach.machines, (machine) => ({
        hostName: machine.address,
        port: machine.port ?? 22,
      })),
      ...(reach.jump === undefined ? {} : { jump: reach.jump }),
    });
  });

/** OpenBao as the deploy environment names it: `BAO_ADDR` and `BAO_TOKEN`. */
export const openBao = Layer.succeed(
  Credentials,
  Config.all({ address: Config.String("BAO_ADDR"), token: Config.Redacted("BAO_TOKEN") }).pipe(
    Effect.orDie,
  ),
);

/**
 * The CA of a deploy (docs/decisions.md, "Access and secrets"): OpenBao's, or, while there is no OpenBao, the bootstrap
 * run's, whose directory `SSH_CA_DIRECTORY` names.
 */
const authority = Effect.gen(function* () {
  const directory = yield* Config.option(Config.String("SSH_CA_DIRECTORY"));
  return Option.isSome(directory)
    ? yield* CertificateAuthority.openLocal(directory.value)
    : yield* CertificateAuthority.makeOpenBao(signers);
});

/** What a live stack's providers log in with: its deploy's CA, and an SSH client certified by it. */
export const logins = (reach: Reach) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const ca = yield* authority;
      const ssh = yield* connect(reach, ca);
      return Layer.mergeAll(Layer.succeed(CertificateAuthority, ca), Layer.succeed(SshClient, ssh));
    }),
  ).pipe(
    Layer.provide(OpenBaoClient.layer.pipe(Layer.provide([openBao, FetchHttpClient.layer]))),
    Layer.provide(BunServices.layer),
    Layer.orDie,
  );
