import { adopt } from "alchemy/AdoptPolicy";
import type { Input } from "alchemy/Input";
import * as Namespace from "alchemy/Namespace";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as OpenBao from "../providers/OpenBao/index.ts";
import * as Secrets from "../Secrets/index.ts";
import { signers } from "./Logins.ts";
import { MachineTrust } from "./MachineTrust.ts";

export interface AccessProps {
  /** The OpenBao server, as `Core` returns it. */
  readonly openbao: { readonly directory: string; readonly host: Input<string> };
  /** The Proxmox machines, as SSH names them: they take logins certified by OpenBao from here on. */
  readonly machines: ReadonlyArray<string>;
  /** The names services show certificates for to each other: all the lab's own CA issues. */
  readonly services: ReadonlyArray<string>;
  /** The names and addresses of the guests: all a host certificate may name. */
  readonly guests: ReadonlyArray<string>;
  /**
   * Whether a login may forward ports: only where guests are reached through a machine (`Reach.jump`).
   * @default false
   */
  readonly forwarding?: boolean;
}

/** Where services' secrets are in OpenBao, and the CA of their certificates. */
export const mounts = { kv: "kv", pki: "pki" } as const;

/** Three hours, as `loginValidity`: the longest a login may last. */
const longestLogin = 3 * 60 * 60;
/** 52 weeks: how long a guest's host certificate lasts (`Proxmox.LxcSsh`). */
const longestHostCertificate = 52 * 7 * 24 * 60 * 60;

/** 52 weeks: how long a service's certificate lasts (`serviceCertificate`). */
const longestCertificate = 52 * 7 * 24 * 60 * 60;
/** Ten years: how long the services' CA lasts. */
const caLifetime = 10 * 365 * 24 * 60 * 60;

/** Where the services' certificates come from, as `Access` returns it once deployed. */
export const Issuer = Schema.Struct({
  mount: Schema.String,
  role: Schema.String,
  /** The CA's certificate (PEM): what one service trusts for another. */
  ca: Schema.String,
});
export type Issuer = typeof Issuer.Type;

/** What `Access` returns, once deployed: what every service's stack takes. */
export const AccessOutput = Schema.Struct({ kv: Schema.String, certificates: Issuer });
export type AccessOutput = typeof AccessOutput.Type;

/** A service's certificate, for `names` and `addresses`, from the lab's own CA. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const serviceCertificate = (
  id: string,
  props: {
    readonly issuer: Issuer;
    readonly names: ReadonlyArray<string>;
    readonly addresses: ReadonlyArray<string>;
  },
) => {
  const { issuer, names, addresses } = props;
  return OpenBao.Certificate(id, { ...issuer, names, addresses, ttl: longestCertificate }).pipe(
    // A plain record: a resource's attributes don't survive a spread.
    Effect.map(({ certificate, key, pfx }) => ({ certificate, key, pfx })),
  );
};

/**
 * Who may log in, once OpenBao runs: its two SSH CAs, for logins and for host keys, with the roles the stacks sign with
 * (`logins`), and each Proxmox machine trusting the first. With it, what else of OpenBao every service builds on: the
 * kv engine their secrets are in, the CA of the certificates they show each other, and the login of OpenBao's own
 * backup. Adopts what a restored OpenBao already has.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const Access = (id: string, props: AccessProps) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const users = yield* OpenBao.SecretsMount("users", { path: signers.user.mount, type: "ssh" });
      const userCa = yield* OpenBao.SshCa("user-ca", { mount: users.path });
      yield* OpenBao.SshRole("user-role", {
        mount: userCa.mount,
        name: signers.user.role,
        certType: "user",
        allowedUsers: ["root"],
        // Without any, a login runs commands and nothing else.
        ...(props.forwarding === true
          ? { defaultExtensions: { "permit-port-forwarding": "" } }
          : {}),
        maxTtl: longestLogin,
      });
      const hosts = yield* OpenBao.SecretsMount("hosts", { path: signers.host.mount, type: "ssh" });
      const hostCa = yield* OpenBao.SshCa("host-ca", { mount: hosts.path });
      yield* OpenBao.SshRole("host-role", {
        mount: hostCa.mount,
        name: signers.host.role,
        certType: "host",
        allowedDomains: props.guests,
        allowBareDomains: true,
        maxTtl: longestHostCertificate,
      });
      yield* Effect.forEach(
        props.machines,
        (host) => MachineTrust(`${host}-trust`, { host, userCaPublicKey: userCa.publicKey }),
        { concurrency: 1, discard: true },
      );

      const approle = yield* OpenBao.AuthMethod("approle", { path: "approle", type: "approle" });
      const kv = yield* OpenBao.SecretsMount("kv", { path: mounts.kv, type: "kv-v2" });
      yield* Secrets.BackupLogin("openbao-backup-login", {
        server: props.openbao,
        mount: approle.path,
      });
      const pki = yield* OpenBao.SecretsMount("pki", {
        path: mounts.pki,
        type: "pki",
        maxTtl: caLifetime,
      });
      const servicesCa = yield* OpenBao.PkiCa("services-ca", {
        mount: pki.path,
        commonName: "Lab services",
        ttl: caLifetime,
      });
      const servicesRole = yield* OpenBao.PkiRole("services-role", {
        mount: servicesCa.mount,
        name: "services",
        allowedNames: props.services,
        maxTtl: longestCertificate,
      });
      return {
        kv: kv.path,
        certificates: {
          mount: servicesRole.mount,
          role: servicesRole.name,
          ca: servicesCa.certificate,
        },
      };
    }),
  ).pipe(adopt(true));
