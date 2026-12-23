import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Schema from "effect/Schema";

/** An ES256 key pair standing in for an issuer such as Forgejo Actions. */
export interface Issuer {
  readonly url: string;
  readonly publicKeyPem: string;
  /** A signed JWT with the given claims, valid for five minutes. */
  readonly sign: (claims: Readonly<Record<string, unknown>>) => Effect.Effect<string>;
}

const toJson = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/** An issuer with a key pair of its own. */
export const makeIssuer = Effect.gen(function* () {
  const keys = yield* Effect.promise(() =>
    crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]),
  );
  const spki = yield* Effect.promise(() => crypto.subtle.exportKey("spki", keys.publicKey));
  const lines = Arr.map(
    Arr.chunksOf(Arr.fromIterable(Base64.encode(new Uint8Array(spki))), 64),
    Arr.join(""),
  );
  const url = "https://issuer.test";
  const issuer: Issuer = {
    url,
    publicKeyPem: `-----BEGIN PUBLIC KEY-----\n${Arr.join(lines, "\n")}\n-----END PUBLIC KEY-----\n`,
    sign: (claims) =>
      Effect.gen(function* () {
        const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
        const header = yield* toJson({ alg: "ES256", typ: "JWT" });
        const payload = yield* toJson({ iss: url, iat: now, nbf: now, exp: now + 300, ...claims });
        const input = `${Base64Url.encode(header)}.${Base64Url.encode(payload)}`;
        const signature = yield* Effect.promise(() =>
          crypto.subtle.sign(
            { name: "ECDSA", hash: "SHA-256" },
            keys.privateKey,
            new TextEncoder().encode(input),
          ),
        );
        return `${input}.${Base64Url.encode(new Uint8Array(signature))}`;
      }).pipe(Effect.orDie),
  };
  return issuer;
});
