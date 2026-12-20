// A CA made for a run, and certificates from it: what the lab gets from OpenBao's CA, for stages that have none.
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Process from "../../src/lib/Process.ts";

const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes"];

/** A run's CA in `directory` (`ca.pem`, `ca.key`), valid a day; returns its certificate. */
export const makeCa = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* Process.run("openssl", [
    "req",
    "-x509",
    ...ec,
    "-keyout",
    path.join(directory, "ca.key"),
    "-out",
    path.join(directory, "ca.pem"),
    "-days",
    "1",
    "-subj",
    "/CN=run-ca",
  ]);
  return yield* fs.readFileString(path.join(directory, "ca.pem"));
});

export interface Certificate {
  /** PEM, the certificate alone. */
  readonly certificate: string;
  /** PEM, its private key. */
  readonly key: Redacted.Redacted;
  /** The certificate and key as PKCS#12, in base64. */
  readonly pfx: Redacted.Redacted;
  /** Path to the PKCS#12 file written in `directory`. */
  readonly pfxPath: string;
}

/** A certificate from the CA `makeCa` made in `directory`, for `name` and optional `addresses` (IPv4). */
export const certificate = Effect.fnUntraced(function* (options: {
  readonly directory: string;
  readonly name: string;
  readonly addresses?: ReadonlyArray<string>;
  /** Include `DNS:${name}` in `subjectAltName`. Set `false` for IP-only certificates. @default true */
  readonly dns?: boolean;
  /** Basename for the generated files in `directory`. @default options.name */
  readonly file?: string;
  /** PKCS#12 export passphrase. @default "" */
  readonly passphrase?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = options.file ?? options.name;
  const file = (suffix: string) => path.join(options.directory, `${base}.${suffix}`);
  const ca = (suffix: string) => path.join(options.directory, `ca.${suffix}`);
  const names = [
    ...(options.dns === false ? [] : [`DNS:${options.name}`]),
    ...Arr.map(options.addresses ?? [], (address) => `IP:${address}`),
  ];
  yield* Process.run("openssl", [
    "req",
    ...ec,
    "-keyout",
    file("key"),
    "-out",
    file("csr"),
    "-subj",
    `/CN=${options.name}`,
  ]);
  yield* fs.writeFileString(file("ext"), `subjectAltName=${Arr.join(names, ",")}\n`);
  yield* Process.run("openssl", [
    "x509",
    "-req",
    "-in",
    file("csr"),
    "-CA",
    ca("pem"),
    "-CAkey",
    ca("key"),
    "-CAcreateserial",
    "-out",
    file("pem"),
    "-days",
    "1",
    "-extfile",
    file("ext"),
  ]);
  yield* Process.run(
    "openssl",
    [
      "pkcs12",
      "-export",
      "-out",
      file("pfx"),
      "-inkey",
      file("key"),
      "-in",
      file("pem"),
      "-passout",
      "stdin",
    ],
    { stdin: `${options.passphrase ?? ""}\n` },
  );
  const pfxPath = file("pfx");
  const pfx = yield* fs.readFile(pfxPath);
  const pem = yield* fs.readFileString(file("pem"));
  const key = yield* fs.readFileString(file("key"));
  return {
    certificate: pem,
    key: Redacted.make(key),
    pfx: Redacted.make(Buffer.from(pfx).toString("base64")),
    pfxPath,
  } satisfies Certificate;
});
