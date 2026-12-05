// The router's certificate, pinned (quirk 6): calls go to the router's address directly, with no proxy, and trust
// exactly the certificate it presents. Bun's fetch checks the chain before anything is sent, so a server with
// another certificate never sees a request: not the API key, not the login.
//
// What Bun accepts as the pin is the whole certificate, not only its key: a certificate re-issued for the same key
// is refused too (checked on Bun 1.4.5), so a router that makes a new certificate needs it put here first. On top of
// the chain, the presented key is compared with the pinned one, which also stands in for the name check: the
// router's certificate names `unifi.local`, never its address.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- effect/crypto reads no X.509 certificates.
import { createHash, X509Certificate } from "node:crypto";
import type { PeerCertificate } from "node:tls";

/** The SHA-256 of a certificate's public key (its SubjectPublicKeyInfo), base64, as HPKP pins it. */
export const publicKeySha256 = (certificate: string | Buffer): string =>
  createHash("sha256")
    .update(new X509Certificate(certificate).publicKey.export({ type: "spki", format: "der" }))
    .digest("base64");

/** The `code` of the error a refused key fails a request with. */
export const keyMismatchCode = "ERR_UNIFI_PINNED_KEY_MISMATCH";

/** Bun's fetch options that trust only `certificate`, at any address, and only with its key. */
export const pinnedTls = (certificate: string): NonNullable<BunFetchRequestInit["tls"]> => {
  const pinned = publicKeySha256(certificate);
  return {
    ca: certificate,
    rejectUnauthorized: true,
    checkServerIdentity: (_host: string, presented: PeerCertificate) => {
      const found = publicKeySha256(presented.raw);
      if (found === pinned) return undefined;
      return Object.assign(
        new Error(`the presented key ${found} is not the pinned key ${pinned}`),
        { code: keyMismatchCode },
      );
    },
  };
};

/** The `code` of the error a request that is not HTTPS fails with: the pin can't apply to it. */
export const notHttpsCode = "ERR_UNIFI_NOT_HTTPS";

const urlOf = (input: string | URL | Request) =>
  input instanceof Request ? new URL(input.url) : new URL(input);

/**
 * `fetch`, with every request trusting only `certificate` (see `pinnedTls`): HTTPS only, straight to the address
 * (the proxy settings of the environment ignored), and no redirect followed.
 */
export const pinnedFetch = (certificate: string): typeof globalThis.fetch => {
  const tls = pinnedTls(certificate);
  return Object.assign(
    (input: string | URL | Request, init?: BunFetchRequestInit) =>
      urlOf(input).protocol === "https:"
        ? // oxlint-disable-next-line effecttsgo/global-fetch -- the fetch FetchHttpClient calls, with Bun's TLS option.
          globalThis.fetch(input, { ...init, tls, proxy: false, redirect: "error" })
        : Promise.reject(
            Object.assign(
              new Error(`${urlOf(input).origin} is not HTTPS: the pinned certificate can't apply`),
              {
                code: notHttpsCode,
              },
            ),
          ),
    { preconnect: globalThis.fetch.preconnect },
  );
};

/** Whether a failed request failed in TLS: the chain, the expiry or the pinned key. */
export const isCertificateFailure = (cause: unknown): boolean => {
  if (typeof cause !== "object" || cause === null || !("code" in cause)) return false;
  const code = cause.code;
  return (
    typeof code === "string" &&
    (code === keyMismatchCode ||
      code === notHttpsCode ||
      /CERT|SELF_SIGNED|TLS|SSL|ISSUER|SIGNATURE/.test(code))
  );
};
