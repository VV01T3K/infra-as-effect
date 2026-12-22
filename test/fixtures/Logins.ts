// Logins a test swaps under running providers, as the bootstrap run swaps its own CA for OpenBao's (docs/decisions.md,
// "Access and secrets").
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type { Logins } from "../../src/Lab/index.ts";
import type { CertificateAuthority } from "../../src/lib/Ssh/CertificateAuthority.ts";
import type { SshClient } from "../../src/lib/Ssh/SshClient.ts";

/** The CA the providers sign with, and the client certified by it. */
export type Current = Ref.Ref<Pick<Logins, "ca" | "ssh">>;

/** An SSH client that runs through whichever `current` holds. */
export const currentSsh = (current: Current): SshClient["Service"] => ({
  get config() {
    return Ref.getUnsafe(current).ssh.config;
  },
  exec: (host, script, options) =>
    Ref.get(current).pipe(Effect.flatMap(({ ssh }) => ssh.exec(host, script, options))),
  run: (host, script, options) =>
    Ref.get(current).pipe(Effect.flatMap(({ ssh }) => ssh.run(host, script, options))),
});

/** A CA that signs with whichever `current` holds. */
export const currentCa = (current: Current): CertificateAuthority["Service"] => ({
  get userCaPublicKey() {
    return Ref.getUnsafe(current).ca.userCaPublicKey;
  },
  get hostCaPublicKey() {
    return Ref.getUnsafe(current).ca.hostCaPublicKey;
  },
  signUserKey: (request) =>
    Ref.get(current).pipe(Effect.flatMap(({ ca }) => ca.signUserKey(request))),
  signHostKey: (request) =>
    Ref.get(current).pipe(Effect.flatMap(({ ca }) => ca.signHostKey(request))),
});
