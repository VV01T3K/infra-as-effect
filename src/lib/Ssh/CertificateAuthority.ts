import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { OpenBaoClient } from "../../providers/OpenBao/Client.ts";
import * as Owner from "../Owner.ts";
import * as Process from "../Process.ts";

export class CertificateAuthorityError extends Schema.TaggedError<
  CertificateAuthorityError,
  { readonly brand: unique symbol }
>()("CertificateAuthorityError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const notOpened = (cause: Error) =>
  CertificateAuthorityError.make({
    message: `could not open the local CA: ${cause.message}`,
    cause,
  });

/** How far before now a local certificate becomes valid, in seconds: for clocks that run behind this computer's. */
const backdated = 5 * 60;

export interface SignRequest {
  /** The OpenSSH public key to certify, as in a `.pub` file. */
  readonly publicKey: string;
  /** User names the certificate may log in as, or names the host may be reached by. */
  readonly principals: ReadonlyArray<string>;
  /** How long the certificate stays valid, from now. */
  readonly validity: Duration.Input;
}

/** Signs user keys (logins) and host keys, with two CAs: locally for tests, or with OpenBao's SSH engines. */
export class CertificateAuthority extends Context.Service<
  CertificateAuthority,
  {
    /** Public key of the CA that signs user keys: what sshd's `TrustedUserCAKeys` names. */
    readonly userCaPublicKey: string;
    /** Public key of the CA that signs host keys: what a client's `@cert-authority` line names. */
    readonly hostCaPublicKey: string;
    /** Returns the certificate for a user key, as in a `-cert.pub` file. */
    readonly signUserKey: (
      request: SignRequest,
    ) => Effect.Effect<string, CertificateAuthorityError>;
    /** Returns the certificate for a host key, as in a `-cert.pub` file. */
    readonly signHostKey: (
      request: SignRequest,
    ) => Effect.Effect<string, CertificateAuthorityError>;
  }
>()("infra-as-effect/lib/Ssh/CertificateAuthority") {
  /**
   * The CA whose two keys (`user-ca`, `host-ca`) are in `directory` on this computer, signing with `ssh-keygen`. Keys
   * that aren't there are made: every process given the same directory signs with the same CA.
   */
  static readonly openLocal: (
    directory: string,
  ) => Effect.Effect<
    CertificateAuthority["Service"],
    CertificateAuthorityError,
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  > = Effect.fn("CertificateAuthority.openLocal")(function* (directory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const services = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>();

    const makeCa = Effect.fnUntraced(function* (name: string) {
      const key = path.join(directory, name);
      if (!(yield* fs.exists(key))) {
        yield* Process.run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", key]);
      }
      const publicKey = yield* fs.readFileString(`${key}.pub`);
      return { key, publicKey: Str.trim(publicKey) };
    });
    const userCa = yield* makeCa("user-ca");
    const hostCa = yield* makeCa("host-ca");

    const sign = (ca: { readonly key: string }, kind: "user" | "host") =>
      Effect.fnUntraced(
        function* (request: SignRequest) {
          const validity = Duration.fromInputUnsafe(request.validity);
          const principals = Arr.join(request.principals, ",");
          const work = yield* fs.makeTempDirectoryScoped({ directory });
          const key = path.join(work, "key");
          yield* fs.writeFileString(`${key}.pub`, `${Str.trim(request.publicKey)}\n`);
          yield* Process.run("ssh-keygen", [
            "-q",
            "-s",
            ca.key,
            "-I",
            principals,
            "-n",
            principals,
            "-V",
            `-${backdated}s:+${Math.ceil(Duration.toSeconds(validity))}s`,
            ...(kind === "host" ? ["-h"] : []),
            `${key}.pub`,
          ]);
          const certificate = yield* fs.readFileString(`${key}-cert.pub`);
          return Str.trim(certificate);
        },
        Effect.scoped,
        Effect.provide(services),
        Effect.mapError((cause) =>
          CertificateAuthorityError.make({
            message: `could not sign the ${kind} key: ${cause.message}`,
            cause,
          }),
        ),
      );

    return CertificateAuthority.of({
      userCaPublicKey: userCa.publicKey,
      hostCaPublicKey: hostCa.publicKey,
      signUserKey: sign(userCa, "user"),
      signHostKey: sign(hostCa, "host"),
    });
  }, Effect.mapError(notOpened));

  /** A new CA in a temporary directory (`openLocal`), deleted with the scope. */
  static readonly makeLocal = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({
      prefix: yield* Owner.prefix("infra-as-effect-ca"),
    });
    return yield* CertificateAuthority.openLocal(directory);
  }).pipe(
    Effect.mapError((cause) =>
      Schema.is(CertificateAuthorityError)(cause) ? cause : notOpened(cause),
    ),
  );

  static readonly layerLocal = Layer.effect(CertificateAuthority, CertificateAuthority.makeLocal);

  /**
   * OpenBao's SSH engines: `user` signs logins and `host` host keys, each with its role. The token needs `update` on
   * both `<mount>/sign/<role>` and `read` on `<mount>/config/ca`.
   */
  static readonly makeOpenBao = Effect.fn("CertificateAuthority.makeOpenBao")(
    function* (options: { readonly user: OpenBaoSigner; readonly host: OpenBaoSigner }) {
      const bao = yield* OpenBaoClient;
      const publicKey = (signer: OpenBaoSigner) =>
        bao
          .read(`${signer.mount}/config/ca`, `reading the CA of ${signer.mount}`, CaPublicKey)
          .pipe(
            Effect.flatMap((found) =>
              found === undefined
                ? Effect.fail(
                    CertificateAuthorityError.make({
                      message: `${signer.mount} in OpenBao has no CA`,
                    }),
                  )
                : Effect.succeed(Str.trim(found.public_key)),
            ),
          );
      const userCaPublicKey = yield* publicKey(options.user);
      const hostCaPublicKey = yield* publicKey(options.host);

      const sign = (signer: OpenBaoSigner, kind: "user" | "host") =>
        Effect.fnUntraced(
          function* (request: SignRequest) {
            const validity = Duration.fromInputUnsafe(request.validity);
            const signed = yield* bao.write(
              `${signer.mount}/sign/${signer.role}`,
              `signing a ${kind} key with ${signer.mount}/${signer.role}`,
              {
                public_key: Str.trim(request.publicKey),
                valid_principals: Arr.join(request.principals, ","),
                ttl: `${Math.ceil(Duration.toSeconds(validity))}s`,
                cert_type: kind,
              },
            );
            const decoded = yield* Schema.decodeUnknownEffect(Signed)(signed);
            return Str.trim(decoded.signed_key);
          },
          Effect.mapError((cause) =>
            CertificateAuthorityError.make({
              message: `could not sign the ${kind} key: ${cause.message}`,
              cause,
            }),
          ),
        );

      return CertificateAuthority.of({
        userCaPublicKey,
        hostCaPublicKey,
        signUserKey: sign(options.user, "user"),
        signHostKey: sign(options.host, "host"),
      });
    },
    Effect.mapError((cause) =>
      Schema.is(CertificateAuthorityError)(cause)
        ? cause
        : CertificateAuthorityError.make({
            message: `could not use OpenBao's SSH CAs: ${cause.message}`,
            cause,
          }),
    ),
  );

  static readonly layerOpenBao = (options: {
    readonly user: OpenBaoSigner;
    readonly host: OpenBaoSigner;
  }) => Layer.effect(CertificateAuthority, CertificateAuthority.makeOpenBao(options));
}

/** An OpenBao SSH engine and the role it signs with. */
export interface OpenBaoSigner {
  /** The SSH engine's path, e.g. `ssh-user`. */
  readonly mount: string;
  /** The signing role, e.g. `owner`. */
  readonly role: string;
}

const CaPublicKey = Schema.Struct({ public_key: Schema.String });
const Signed = Schema.Struct({ signed_key: Schema.String });
