import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Process from "../../lib/Process.ts";
import { OpenBaoClient } from "./Client.ts";
import { OpenBaoUnexpectedResponse } from "./Errors.ts";
import type { Providers } from "./Providers.ts";
import { checkName, checkSeconds } from "./Role.ts";

export interface CertificateProps {
  /** The PKI engine's path. */
  mount: string;
  /** The `PkiRole` that issues it. */
  role: string;
  /** The CA it comes from, as `PkiCa` returns its certificate: another one issues it anew. */
  ca: string;
  /** The names it is for. */
  names: ReadonlyArray<string>;
  /** The IP addresses it is for. @default [] */
  addresses?: ReadonlyArray<string>;
  /** How long it lasts, in seconds, at most the role's `maxTtl`. */
  ttl: number;
}

export interface CertificateAttributes {
  /** PEM, the certificate alone: its CA is the root whoever checks it trusts. */
  certificate: string;
  /** PEM, its private key. */
  key: Redacted.Redacted;
  /** The certificate and key as PKCS#12 without a password, in base64, for what reads no PEM. */
  pfx: Redacted.Redacted;
  ca: string;
  names: ReadonlyArray<string>;
  addresses: ReadonlyArray<string>;
  /** When it runs out, in milliseconds. */
  validUntil: number;
}

/**
 * A server's certificate from a PKI engine, with its key, kept in the state. Issued anew, with a new key, when a
 * deploy finds less than a third of its lifetime left, its names or addresses changed, or its CA another one. Removing
 * it forgets it: nothing is revoked.
 *
 * @example
 * ```typescript
 * const tls = yield* OpenBao.Certificate("forgejo-tls", {
 *   mount: role.mount,
 *   role: role.name,
 *   ca: ca.certificate,
 *   names: ["git.lab.example.test"],
 *   addresses: ["10.0.0.5"],
 *   ttl: 52 * 7 * 24 * 60 * 60,
 * });
 * ```
 */
export interface Certificate extends Resource<
  "OpenBao.Certificate",
  CertificateProps,
  CertificateAttributes,
  never,
  Providers
> {}

export const Certificate = Resource<Certificate>("OpenBao.Certificate");

const resourceType = "OpenBao.Certificate";

const Issued = Schema.Struct({
  certificate: Schema.String,
  private_key: Schema.String,
  /** In seconds. */
  expiration: Schema.Int,
});

const line = (values: ReadonlyArray<string>) => Arr.join(values, ",");

export const CertificateProvider = Provider.effect(
  Certificate,
  Effect.gen(function* () {
    const bao = yield* OpenBaoClient;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    /** Both, as PKCS#12: they go in on standard input, and come out in base64. */
    const toPfx = (pem: string) =>
      Process.run("sh", ["-c", "openssl pkcs12 -export -passout pass: | base64 | tr -d '\\n'"], {
        stdin: pem,
      }).pipe(
        // The pipe's exit code is that of its end: openssl failing shows as no output.
        Effect.filterOrFail(Str.isNonEmpty, () =>
          Process.CommandError.make({ command: "openssl pkcs12", stderr: "it wrote nothing" }),
        ),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );

    return Certificate.Provider.of({
      list: () => Effect.succeed([]),

      // Only the state has it.
      read: ({ output }) => Effect.succeed(output),

      diff: Effect.fn(function* ({ news, output }) {
        if (!isResolved(news) || output === undefined) return undefined;
        const now = yield* Clock.currentTimeMillis;
        const current =
          output.ca === news.ca &&
          line(output.names) === line(news.names) &&
          line(output.addresses) === line(news.addresses ?? []) &&
          output.validUntil - now > (news.ttl * 1000) / 3;
        return current
          ? ({ action: "noop" } as const)
          : ({ action: "update", stables: [] } as const);
      }),

      reconcile: Effect.fn(function* ({ news, session }) {
        const mount = yield* checkName({
          resourceType,
          prop: "mount",
          value: news.mount,
          mount: true,
        });
        const role = yield* checkName({ resourceType, prop: "role", value: news.role });
        yield* checkSeconds({ resourceType, prop: "ttl", value: news.ttl });
        const addresses = news.addresses ?? [];
        const operation = `issuing a certificate for ${line([...news.names, ...addresses])}`;
        const path = `${mount}/issue/${role}`;
        yield* session.note(operation);
        const answer = yield* bao.write(path, operation, {
          common_name: news.names[0] ?? "",
          alt_names: line(Arr.drop(news.names, 1)),
          ip_sans: line(addresses),
          ttl: `${news.ttl}s`,
          private_key_format: "pkcs8",
        });
        const issued = yield* Schema.decodeUnknownEffect(Issued)(answer).pipe(
          // The cause would name what it read: the key.
          Effect.mapError(() =>
            OpenBaoUnexpectedResponse.make({
              operation,
              path,
              reason: "no certificate, key and expiration",
            }),
          ),
        );
        const certificate = `${Str.trim(issued.certificate)}\n`;
        const key = `${Str.trim(issued.private_key)}\n`;
        const pfx = yield* toPfx(`${key}${certificate}`);
        const attributes: CertificateAttributes = {
          certificate,
          key: Redacted.make(key),
          pfx: Redacted.make(pfx),
          ca: news.ca,
          names: news.names,
          addresses,
          validUntil: issued.expiration * 1000,
        };
        return attributes;
      }),

      delete: () => Effect.void,
    });
  }),
);
