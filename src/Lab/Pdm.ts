import * as Namespace from "alchemy/Namespace";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { SshClient } from "../lib/Ssh/SshClient.ts";
import { Pdm, type PdmMachine } from "../Pdm/index.ts";
import { type AccessOutput, serviceCertificate } from "./Access.ts";

export interface LabPdmProps<Machine extends string> {
  /** PDM's guest: its SSH destination and its address. */
  readonly host: string;
  readonly address: string;
  /** The name the proxy asks PDM's certificate for (`Inventory`'s backend). */
  readonly serverName: string;
  /** What `Access` returned, once deployed. */
  readonly access: AccessOutput;
  readonly rootPasswordHash: Redacted.Redacted;
  readonly machines: { readonly [M in Machine]: PdmMachine };
}

/** Proxmox Datacenter Manager on its guest, with a certificate from the lab's own CA. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const LabPdm = <const Machine extends string>(id: string, props: LabPdmProps<Machine>) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const tls = yield* serviceCertificate("certificate", {
        issuer: props.access.certificates,
        names: [props.serverName],
        addresses: [props.address],
      });
      return yield* Pdm("pdm", {
        guest: { host: props.host },
        tls,
        rootPasswordHash: props.rootPasswordHash,
        machines: props.machines,
      });
    }),
  );

/** What a machine's guests stack returns: PDM's login on that machine (`PdmAccess`), made through its API. */
export const GuestsOutput = Schema.Struct({
  pdm: Schema.Struct({ authid: Schema.String, secret: Schema.Redacted(Schema.String) }),
});

/**
 * SHA-256 of the certificate `machine`'s API shows now, read over SSH: its own (`pveproxy-ssl.pem`), else the one from
 * Proxmox VE's CA. Proxmox VE renews that one by itself; the next deploy tells PDM.
 */
export const apiFingerprint = Effect.fn("Lab.apiFingerprint")(function* (machine: string) {
  const ssh = yield* SshClient;
  const printed = yield* ssh.run(
    machine,
    `cert=/etc/pve/local/pveproxy-ssl.pem
[ -e "$cert" ] || cert=/etc/pve/local/pve-ssl.pem
openssl x509 -in "$cert" -noout -fingerprint -sha256`,
  );
  return Str.replace(/^.*=/, "")(Str.trim(printed));
});
