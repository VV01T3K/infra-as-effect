import { adopt } from "alchemy/AdoptPolicy";
import type { Input } from "alchemy/Input";
import * as Namespace from "alchemy/Namespace";
import * as Effect from "effect/Effect";
import * as OpenBao from "../providers/OpenBao/index.ts";
import * as Secrets from "../Secrets/index.ts";
import { signers } from "./Logins.ts";
import { MachineTrust } from "./MachineTrust.ts";

export interface AccessProps {
  /** The OpenBao server, as `Core` returns it. */
  readonly openbao: { readonly directory: string; readonly host: Input<string> };
  /** The Proxmox machines, as SSH names them: they take logins certified by OpenBao from here on. */
  readonly machines: ReadonlyArray<string>;
  /** The names and addresses of the guests: all a host certificate may name. */
  readonly guests: ReadonlyArray<string>;
  /**
   * Whether a login may forward ports: only where guests are reached through a machine (`Reach.jump`).
   * @default false
   */
  readonly forwarding?: boolean;
}

/** Three hours, as `loginValidity`: the longest a login may last. */
const longestLogin = 3 * 60 * 60;
/** 52 weeks: how long a guest's host certificate lasts (`Proxmox.LxcSsh`). */
const longestHostCertificate = 52 * 7 * 24 * 60 * 60;

/**
 * Who may log in, once OpenBao runs: its two SSH CAs, for logins and for host keys, with the roles the stacks sign with
 * (`logins`), and each Proxmox machine trusting the first. With it, what else of OpenBao every service builds on: the
 * kv engine their secrets are in, and the login of OpenBao's own backup. Adopts what a restored OpenBao already has.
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
      const kv = yield* OpenBao.SecretsMount("kv", { path: "kv", type: "kv-v2" });
      yield* Secrets.BackupLogin("openbao-backup-login", {
        server: props.openbao,
        mount: approle.path,
      });
      return { kv: kv.path };
    }),
  ).pipe(adopt(true));
